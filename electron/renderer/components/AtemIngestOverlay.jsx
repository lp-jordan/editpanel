/**
 * AtemIngestOverlay — three-stage ATEM footage ingest flow.
 *
 * Stage 1 — browse:   connect to ATEM FTP, list sessions, user selects which to pull
 * Stage 2 — configure: choose local destination folder, review summary, start
 * Stage 3 — progress:  live per-file progress; cancel; completion state
 *
 * The run itself (copy progress, the report, the Resolve import) lives in the
 * main process (workers/atem_ingest_run.js): the overlay can close mid-ingest
 * and reopens onto the same run. App starts the import once the Start project
 * is open in Resolve.
 *
 * Props:
 *   open           — boolean
 *   onClose        — () => void
 *   atemHost       — string (from preferences, default 172.20.10.241)
 *   resolveConnected — boolean (gates the Import-into-Resolve toggle)
 *   resolveProject   — string  (open project name, shown on the toggle)
 */
const IMPORT_DEFAULT_BIN = 'FOOTAGE / ATEM';
const DEFAULT_EXCLUDED_CAMS = [5, 7, 8];
const SORT_KEY = 'atemIngest.sort';

function readAtemSort() {
  try { return localStorage.getItem(SORT_KEY) === 'name' ? 'name' : 'date'; } catch (_) { return 'date'; }
}

/** Date: newest first (undated last). Name: A–Z, numbers in order. */
function sortAtemSessions(list, by) {
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  return [...list].sort((a, b) => {
    if (by === 'name') return byName(a, b);
    const ta = a.modifiedMs ?? -Infinity;
    const tb = b.modifiedMs ?? -Infinity;
    return tb !== ta ? tb - ta : byName(a, b);
  });
}

function atemSessionDate(ms) {
  if (ms == null) return '';
  const d = new Date(ms);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }) }) +
    ' ' + d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

/** "about 12 min left", "about 1 h 5 min left", "less than a minute left". */
function atemTimeLeft(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '';
  if (sec < 60) return 'less than a minute left';
  const mins = Math.round(sec / 60);
  if (mins < 60) return `about ${mins} min left`;
  return `about ${Math.floor(mins / 60)} h ${mins % 60} min left`;
}

function AtemIngestOverlay({ open, onClose, atemHost, resolveConnected, resolveProject, onLog }) {
  const DEFAULT_HOST = atemHost || '172.20.10.241';

  // ── Stage ──────────────────────────────────────────────
  const [stage, setStage] = React.useState('browse'); // 'browse' | 'configure' | 'progress'

  // ── Browse state ───────────────────────────────────────
  const [host, setHost]         = React.useState(DEFAULT_HOST);
  const [connecting, setConnecting] = React.useState(false);
  const [sessions, setSessions] = React.useState([]);
  const [browseError, setBrowseError] = React.useState(null);
  const [selected, setSelected] = React.useState(new Set());
  const [ingestLogs, setIngestLogs] = React.useState([]); // prior ingest log records
  const [sortBy, setSortByState] = React.useState(readAtemSort); // 'date' | 'name'

  function setSortBy(by) {
    setSortByState(by);
    try { localStorage.setItem(SORT_KEY, by); } catch (_) { /* not remembered */ }
  }

  // ── Configure state ────────────────────────────────────
  const [destination, setDestination] = React.useState('');
  const [excludedCams, setExcludedCams] = React.useState(() => new Set(DEFAULT_EXCLUDED_CAMS));

  // ── Import-into-Resolve state ──────────────────────────
  const [importToResolve, setImportToResolve] = React.useState(false);
  const [importBin, setImportBin]   = React.useState(IMPORT_DEFAULT_BIN);
  const [bins, setBins]             = React.useState([]);
  const [binTree, setBinTree]       = React.useState([]);
  const [binsLoading, setBinsLoading] = React.useState(false);
  // The run held in main (null = none): progress, then the report and import.
  const [run, setRun] = React.useState(null);
  const [starting, setStarting] = React.useState(false);
  const [startError, setStartError] = React.useState(null);

  // Reset when overlay opens; pick up a run in flight (or its report).
  React.useEffect(() => {
    if (!open) return undefined;
    setStage('browse');
    setSessions([]);
    setBrowseError(null);
    setSelected(new Set());
    setDestination('');
    setExcludedCams(new Set(DEFAULT_EXCLUDED_CAMS));
    setHost(DEFAULT_HOST);
    setStartError(null);
    setStarting(false);
    // The toggle starts off each time so an import never fires unexpectedly.
    setImportToResolve(false);
    setImportBin(IMPORT_DEFAULT_BIN);
    if (!window.atemAPI?.snapshot) return undefined;
    let live = true;
    window.atemAPI.snapshot().then(r => {
      if (!live) return;
      const snap = r?.data || null;
      setRun(snap);
      if (snap) setStage('progress');
    }).catch(() => {});
    const off = window.atemAPI.onUpdate((snap) => setRun(snap));
    return () => { live = false; off(); };
  }, [open]);

  // Load the current Resolve project's bins for the import dropdown. Best-effort:
  // on disconnect/error we fall back to the default bin path as the sole option.
  // Mirrors ExportDeliverOverlay's list_media_bins fetch.
  React.useEffect(() => {
    if (!open || !resolveConnected || !window.leaderpassAPI) {
      setBins([]); setBinTree([]); setBinsLoading(false);
      return;
    }
    let cancelled = false;
    setBinsLoading(true);
    window.leaderpassAPI.call('list_media_bins')
      .then(res => {
        if (cancelled) return;
        setBins(Array.isArray(res?.data?.bins) ? res.data.bins : []);
        setBinTree(Array.isArray(res?.data?.bin_tree) ? res.data.bin_tree : []);
      })
      .catch(() => { if (!cancelled) { setBins([]); setBinTree([]); } })
      .finally(() => { if (!cancelled) setBinsLoading(false); });
    return () => { cancelled = true; };
  }, [open, resolveConnected]);

  const ingestRunning = !!run && run.state === 'running';

  // The run was cleared elsewhere (Jobs panel): back to the session list.
  React.useEffect(() => {
    if (stage === 'progress' && !run) setStage('browse');
  }, [stage, run]);

  function requestClose() {
    onClose?.();
  }

  // Escape-to-close — second escape route in case the X button gets eaten
  // by an OS drag region or some other Electron quirk. Closing never stops a
  // run: it keeps going in the main process.
  React.useEffect(() => {
    if (!open) return;
    function onKey(e) {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose?.();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  // Auto-connect when browse stage is shown (not while a run is on screen)
  React.useEffect(() => {
    if (!open || stage !== 'browse' || run || sessions.length > 0 || connecting) return;
    handleConnect();
  }, [open, stage, run]);

  // ── Helpers ─────────────────────────────────────────────

  function formatBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.floor(Math.log(bytes) / Math.log(1024));
    return `${(bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
  }

  function sessionWasIngested(sessionName) {
    return ingestLogs.some(l => l.session === sessionName && l.state === 'completed');
  }

  // ── Actions ─────────────────────────────────────────────

  async function handleConnect() {
    if (!window.atemAPI) {
      setBrowseError({ message: 'ATEM ingest isn’t available in this build.', detail: 'atemAPI not available' });
      onLog?.('[ATEM] atemAPI not available');
      return;
    }
    setConnecting(true);
    setBrowseError(null);
    setSessions([]);
    onLog?.(`[ATEM] Connecting to ${host}…`);

    try {
      // Load prior ingest logs for status badges
      const logsRes = await window.atemAPI.getIngestLogs(100);
      setIngestLogs(logsRes?.data ?? []);
    } catch (_) {}

    let result;
    try {
      result = await window.atemAPI.listSessions(host);
    } catch (err) {
      setConnecting(false);
      const msg = err?.message || String(err);
      setBrowseError({ message: `Couldn’t reach the ATEM at ${host}.`, detail: msg });
      onLog?.(`[ATEM] Error: ${msg}`);
      return;
    }

    setConnecting(false);

    if (!result?.ok) {
      const errMsg = result?.error || 'Could not connect to ATEM FTP';
      setBrowseError({ message: `Couldn’t reach the ATEM at ${host}.`, detail: errMsg });
      onLog?.(`[ATEM] Connect failed: ${errMsg}`);
      return;
    }

    const count = result.data?.length ?? 0;
    setSessions(result.data ?? []);
    onLog?.(`[ATEM] Connected — ${count} session${count !== 1 ? 's' : ''} found`);
  }

  function toggleSession(name) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(name)) next.delete(name);
      else next.add(name);
      return next;
    });
  }

  function toggleAll() {
    if (selected.size === sessions.length) {
      setSelected(new Set());
    } else {
      setSelected(new Set(sessions.map(s => s.name)));
    }
  }

  function toggleCam(camNumber) {
    setExcludedCams(prev => {
      const next = new Set(prev);
      if (next.has(camNumber)) next.delete(camNumber);
      else next.add(camNumber);
      return next;
    });
  }

  async function handlePickDestination() {
    if (!window.dialogAPI) return;
    const result = await window.dialogAPI.pickFolder();
    if (!result.canceled && result.folderPath) {
      setDestination(result.folderPath);
    }
  }

  async function handleStartIngest() {
    if (!destination || ingestSessions.length === 0 || starting) return;
    setStarting(true);
    setStartError(null);
    let res;
    try {
      res = await window.atemAPI?.startIngest({
        host,
        sessions: ingestSessions,
        destination,
        importOpts: {
          wanted: importToResolve && resolveConnected,
          bin: importBin || IMPORT_DEFAULT_BIN,
          target: importToResolve && resolveProject ? resolveProject : null,
        },
      });
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    } finally {
      setStarting(false);
    }
    if (!res?.ok) {
      onLog?.(`[ATEM] Ingest didn't start: ${res?.error || 'unknown error'}`);
      setStartError(res?.error || 'unknown error');
      return;
    }
    setRun(res.run || null);
    setStage('progress');
  }

  async function handleCancel() {
    if (!run || run.cancelRequested) return;
    try {
      await window.atemAPI?.cancelIngest();
    } catch (err) {
      onLog?.(`[ATEM] Cancel failed: ${err?.message || String(err)}`);
    }
  }

  // Done clears the run (and skips an import still waiting for its project).
  async function handleDone() {
    try { await window.atemAPI?.dismiss(); } catch (_) {}
    setRun(null);
    onClose?.();
  }

  // ── Selected summary ────────────────────────────────────

  const selectedSessions = sessions.filter(s => selected.has(s.name));
  const availableCams = [...new Set(
    selectedSessions.flatMap(s => s.files.map(f => f.camNumber)).filter(n => n != null)
  )].sort((a, b) => a - b);
  // Selected sessions narrowed to the checked cameras. Files with no camera in
  // their name have no checkbox, so they always come along.
  const ingestSessions = selectedSessions
    .map(s => {
      const files = s.files.filter(f => !excludedCams.has(f.camNumber));
      return {
        ...s,
        files,
        fileCount: files.length,
        totalBytes: files.reduce((sum, f) => sum + f.size, 0),
      };
    })
    .filter(s => s.files.length > 0);
  const selectedFileCount = ingestSessions.reduce((s, ss) => s + ss.fileCount, 0);
  const selectedBytes     = ingestSessions.reduce((s, ss) => s + ss.totalBytes, 0);

  // ── Render stages ────────────────────────────────────────

  function renderBrowse() {
    return (
      <>
        <div className="atem-host-bar">
          <input
            className="atem-host-input"
            type="text"
            value={host}
            onChange={e => setHost(e.target.value)}
            onKeyDown={e => e.key === 'Enter' && handleConnect()}
            placeholder="ATEM address"
          />
          <button className="btn ghost atem-connect-btn" onClick={handleConnect} disabled={connecting}>
            {connecting ? 'Connecting…' : 'Connect'}
          </button>
        </div>

        {browseError && (
          <p className="notice error" title={browseError.detail || undefined}>{browseError.message}</p>
        )}

        {connecting && !browseError && (
          <div className="run-loading">
            <span className="spinner" />
            <span>Connecting to the ATEM…</span>
          </div>
        )}

        {!connecting && sessions.length > 0 && (
          <>
            <div className="atem-session-controls">
              <button className="atem-select-all-btn" onClick={toggleAll}>
                {selected.size === sessions.length ? 'Deselect all' : 'Select all'}
              </button>
              <div className="atem-session-controls-right">
                <div className="ct-seg" role="radiogroup" aria-label="Sort sessions">
                  {[['date', 'Date'], ['name', 'Name']].map(([k, t]) => (
                    <button key={k} type="button" role="radio" aria-checked={sortBy === k}
                      className={`ct-seg-btn${sortBy === k ? ' is-on' : ''}`} onClick={() => setSortBy(k)}>{t}</button>
                  ))}
                </div>
                <span className="atem-session-count">{sessions.length} session{sessions.length !== 1 ? 's' : ''}</span>
              </div>
            </div>

            <div className="atem-session-list">
              {sortAtemSessions(sessions, sortBy).map(session => {
                const ingested = sessionWasIngested(session.name);
                const isSelected = selected.has(session.name);
                return (
                  <label
                    key={session.name}
                    className={`atem-session-row${isSelected ? ' selected' : ''}`}
                  >
                    <input
                      type="checkbox"
                      className="atem-session-checkbox"
                      checked={isSelected}
                      onChange={() => toggleSession(session.name)}
                    />
                    <div className="atem-session-info">
                      <span className="atem-session-name">{session.name}</span>
                      <span className="atem-session-meta">
                        {session.fileCount} file{session.fileCount !== 1 ? 's' : ''}
                        {' · '}
                        {formatBytes(session.totalBytes)}
                        {session.modifiedMs != null && <>{' · '}{atemSessionDate(session.modifiedMs)}</>}
                      </span>
                    </div>
                    {ingested && <span className="tag success">Ingested</span>}
                  </label>
                );
              })}
            </div>
          </>
        )}

        {!connecting && sessions.length === 0 && !browseError && (
          <p className="run-empty">No recording sessions on this drive.</p>
        )}
      </>
    );
  }

  function renderConfigure() {
    return (
      <div className="atem-configure">
        <div className="atem-summary-card">
          <p className="atem-summary-line"><strong>{ingestSessions.length}</strong> session{ingestSessions.length !== 1 ? 's' : ''}</p>
          <p className="atem-summary-line"><strong>{selectedFileCount}</strong> file{selectedFileCount !== 1 ? 's' : ''}</p>
          <p className="atem-summary-line"><strong>{formatBytes(selectedBytes)}</strong> total</p>
        </div>

        {availableCams.length > 0 && (
          <div className="atem-dest-section">
            <p className="atem-field-label">Cameras</p>
            <div className="atem-cam-grid">
              {availableCams.map(cam => (
                <label key={cam} className="atem-cam-option">
                  <input
                    type="checkbox"
                    className="atem-session-checkbox"
                    checked={!excludedCams.has(cam)}
                    onChange={() => toggleCam(cam)}
                  />
                  <span>CAM {cam}</span>
                </label>
              ))}
            </div>
          </div>
        )}

        <div className="atem-dest-section">
          <p className="atem-field-label">Destination folder</p>
          <div className="atem-dest-row">
            <span className={`atem-dest-path${destination ? '' : ' placeholder'}`}>
              {destination || 'No folder selected'}
            </span>
            <button className="btn ghost small" onClick={handlePickDestination}>
              Choose…
            </button>
          </div>
        </div>

        {/* Import into Resolve — enabled only when a project is open, since the
            Resolve API can only import into the currently-open project. */}
        <div className={`atem-resolve-toggle${resolveConnected ? '' : ' disabled'}`}>
          <label className="atem-resolve-toggle-inner" style={{ cursor: resolveConnected ? 'pointer' : 'default' }}>
            <div>
              <p className="atem-field-label">Import into Resolve</p>
              <p className="atem-resolve-sub">
                {resolveConnected
                  ? `Project: ${resolveProject || 'Current project'}`
                  : 'Resolve not connected.'}
              </p>
            </div>
            <input
              type="checkbox"
              className="atem-session-checkbox"
              checked={importToResolve}
              disabled={!resolveConnected}
              onChange={e => setImportToResolve(e.target.checked)}
            />
          </label>

          {resolveConnected && importToResolve && (
            <div className="atem-dest-section" style={{ marginTop: 10 }}>
              <p className="atem-field-label">Import bin</p>
              <select
                className="settings-input"
                value={importBin}
                onChange={e => setImportBin(e.target.value)}
                disabled={binsLoading}
              >
                {(() => {
                  const tree = binTree.length
                    ? binTree
                    : bins.map(p => ({ path: p, name: p, depth: 1 }));
                  const paths = tree.map(b => b.path);
                  const options = [...tree];
                  if (importBin && !paths.includes(importBin)) {
                    options.unshift({ path: importBin, name: importBin, depth: 1 });
                  }
                  if (options.length === 0) {
                    options.push({ path: IMPORT_DEFAULT_BIN, name: IMPORT_DEFAULT_BIN, depth: 1 });
                  }
                  return options.map(b => {
                    const indent = b.depth > 1 ? '   '.repeat(b.depth - 1) : '';
                    const missing = !paths.includes(b.path) && paths.length > 0;
                    return (
                      <option key={b.path} value={b.path}>
                        {indent}{b.name}{missing ? ' (will be created)' : ''}
                      </option>
                    );
                  });
                })()}
              </select>
              <p className="hint">
                {binsLoading ? 'Loading bins…' : 'One sub-bin per session and camera.'}
              </p>
            </div>
          )}
        </div>
      </div>
    );
  }

  // Row state → shared .status-dot modifier + short label.
  const FILE_STATE = {
    pending:     { dot: 'is-pending', label: 'Queued' },
    downloading: { dot: 'is-active',  label: 'Copying' },
    done:        { dot: 'is-done',    label: 'Ingested' },
    skipped:     { dot: 'is-skipped', label: 'Already copied' },
    error:       { dot: 'is-error',   label: 'Failed' },
  };

  function renderDoneSummary() {
    const items     = run.items || [];
    const total     = items.length;
    const okCount   = items.filter(i => i.state === 'done' || i.state === 'skipped').length;
    const failCount = items.filter(i => i.state === 'error').length;
    const ingestError    = run.state === 'failed' ? (run.error || 'unknown error') : null;
    const ingestCanceled = run.state === 'canceled';
    const imp = run.import || {};
    const onImportTarget = !imp.target || resolveProject === imp.target;

    let title = 'Ingest complete';
    if (ingestError)         title = 'Ingest failed';
    else if (ingestCanceled) title = 'Ingest canceled';
    else if (failCount > 0)  title = 'Ingest finished with errors';

    return (
      <div className="run-summary">
        <p className="run-summary-title">{title}</p>
        <p className="run-summary-sub">{okCount} of {total} file{total !== 1 ? 's' : ''} ingested.</p>
        {failCount > 0 && (
          <p className="error-text">{failCount} file{failCount !== 1 ? 's' : ''} failed. Details are in the Console.</p>
        )}
        {ingestError && (
          <p className="notice error" title={String(ingestError)}>
            The ingest stopped before it finished. Details are in the Console.
          </p>
        )}
        {imp.wanted && !ingestError && !ingestCanceled && (
          <>
            {imp.state === 'idle' && !resolveConnected && (
              <p className="hint">
                {imp.target
                  ? `Imports when Resolve connects with “${imp.target}” open. Done skips the import.`
                  : 'Imports when Resolve connects. Done skips the import.'}
              </p>
            )}
            {imp.state === 'idle' && resolveConnected && !onImportTarget && (
              <p className="notice warning">
                Open “{imp.target}” in Resolve to import. Done skips the import.
              </p>
            )}
            {(imp.state === 'running' || (imp.state === 'idle' && resolveConnected && onImportTarget)) && (
              <p className="run-loading">
                <span className="spinner small" />
                <span>Importing into Resolve…</span>
              </p>
            )}
            {imp.state === 'done' && (
              <p className="run-summary-sub">
                Imported {imp.imported} clip{imp.imported !== 1 ? 's' : ''} into {imp.bin}{imp.target ? ` in ${imp.target}` : ''}.
                {imp.failed ? ` ${imp.failed} failed.` : ''}
              </p>
            )}
            {imp.state === 'error' && (
              <p className="notice error" title={imp.error || undefined}>
                Couldn’t import the footage into Resolve. Details are in the Console.
              </p>
            )}
          </>
        )}
      </div>
    );
  }

  function renderProgress() {
    if (!run) return null;
    const ingestDone = run.state !== 'running';
    const { filesDone, filesTotal, bytesTotal, bytesFinished } = run;
    const currentProgress = run.current;
    // One bar by bytes: finished files plus the part of the file in flight. Falls back to
    // file counts when the drive reported no sizes.
    const inFlightBytes = !ingestDone && currentProgress && !currentProgress.finished
      ? Math.min(currentProgress.bytes || 0, currentProgress.size || 0)
      : 0;
    const doneBytes = Math.min(bytesTotal, bytesFinished + inFlightBytes);
    let pct = 0;
    if (bytesTotal > 0) pct = Math.min(100, Math.floor((doneBytes / bytesTotal) * 100));
    else if (filesTotal > 0) {
      const inFlight = currentProgress?.size > 0 && !currentProgress.finished ? Math.min(1, currentProgress.bytes / currentProgress.size) : 0;
      pct = Math.min(100, Math.floor(((filesDone + inFlight) / filesTotal) * 100));
    }
    // Time left from the average copy rate so far (bytes actually copied, from the
    // first byte on); waits a few seconds so the first burst doesn't set it.
    const pausedMs = (run.pausedMs || 0) + (run.paused && run.pausedAt ? Date.now() - run.pausedAt : 0);
    const elapsedSec = run.copyStartedAt ? (Date.now() - run.copyStartedAt - pausedMs) / 1000 : 0;
    const rate = elapsedSec >= 3 && run.copiedBytes > 0 ? run.copiedBytes / elapsedSec : 0;
    const timeLeft = rate > 0 && bytesTotal > 0 ? atemTimeLeft((bytesTotal - doneBytes) / rate) : '';

    return (
      <div className="atem-progress-view">
        {ingestDone ? renderDoneSummary() : (
          <div className="run-progress">
            <p className="run-progress-line">
              <span className="atem-progress-pct">{pct}%</span>
              <span>{run.cancelRequested ? 'Canceling…' : run.paused ? 'Paused' : (timeLeft || 'Estimating time…')}</span>
            </p>
            <p className="run-progress-line">
              <span>{filesDone} / {filesTotal} files</span>
              {currentProgress && (
                <>
                  <span>·</span>
                  <span className="run-progress-file">{currentProgress.file}</span>
                  {currentProgress.size > 0 && (
                    <span>{formatBytes(currentProgress.bytes)} / {formatBytes(currentProgress.size)}</span>
                  )}
                </>
              )}
            </p>
            <div className="run-progress-track">
              <div className="run-progress-fill" style={{ width: `${pct}%` }} />
            </div>
          </div>
        )}

        <div className="run-list">
          {(run.items || []).map((item, i) => {
            const st = FILE_STATE[item.state] || FILE_STATE.pending;
            return (
              <div key={i} className={`run-row ${st.dot}`}>
                <span className={`status-dot ${st.dot}`} />
                <span className="run-row-name">{item.file}</span>
                {item.camInfo && (
                  <span className="run-row-meta">CAM {item.camInfo.camNumber}</span>
                )}
                <span className="run-row-state" title={item.state === 'error' ? (item.error || undefined) : undefined}>
                  {st.label}
                </span>
              </div>
            );
          })}
        </div>
      </div>
    );
  }

  if (!open) return null;

  const canProceedToConfigure = selected.size > 0;
  const canStartIngest = destination.length > 0 && ingestSessions.length > 0;

  return (
    <div className="tool-overlay" role="dialog" aria-label="ATEM ingest">
      <header className="tool-header">
        <h2 className="tool-title">ATEM ingest</h2>
        <button
          className="tool-close"
          onClick={requestClose}
          aria-label="Close"
          title={ingestRunning ? 'Close (the ingest keeps going)' : 'Close'}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </header>

      <div className="tool-body tool-body--form">
        {stage === 'browse'    && renderBrowse()}
        {stage === 'configure' && renderConfigure()}
        {stage === 'progress'  && renderProgress()}
        {stage === 'configure' && startError && (
          <p className="notice error" title={String(startError)}>The ingest didn’t start. Details are in the Console.</p>
        )}
      </div>

      <footer className="tool-footer tool-footer--form">
        {stage === 'browse' && (
          <>
            {selected.size > 0 && (
              <span className="tool-footer-status">
                {selected.size} session{selected.size !== 1 ? 's' : ''} selected
              </span>
            )}
            <button
              className="btn primary"
              disabled={!canProceedToConfigure}
              onClick={() => setStage('configure')}
            >
              Next
            </button>
          </>
        )}

        {stage === 'configure' && (
          <>
            <button className="btn ghost" onClick={() => setStage('browse')}>Back</button>
            <button className="btn primary" disabled={!canStartIngest || starting} onClick={handleStartIngest}>
              {starting ? 'Starting…' : 'Start ingest'}
            </button>
          </>
        )}

        {stage === 'progress' && ingestRunning && (
          <button
            className="btn ghost"
            onClick={() => (run.paused ? window.atemAPI?.resume() : window.atemAPI?.pause())}
            disabled={run.cancelRequested}
          >
            {run.paused ? 'Resume' : 'Pause'}
          </button>
        )}

        {stage === 'progress' && ingestRunning && (
          <button className="btn danger" onClick={handleCancel} disabled={run.cancelRequested}>
            {run.cancelRequested ? 'Canceling…' : 'Cancel ingest'}
          </button>
        )}

        {stage === 'progress' && run && !ingestRunning && (
          <button className="btn primary" onClick={handleDone} disabled={run.import?.state === 'running'}>Done</button>
        )}
      </footer>
    </div>
  );
}
