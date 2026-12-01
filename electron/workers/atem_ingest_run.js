'use strict';

/**
 * atem_ingest_run.js — the ATEM ingest run, held in the main process.
 *
 * The FTP copy (atem_ftp.ingestSessions) always ran in main; this keeps its
 * progress and the follow-up Resolve import here too, so the ATEM overlay can
 * close mid-run and reopen onto the same run (same model as card ingest).
 *
 * Snapshot (broadcast on 'atem-ingest:update', null after dismiss):
 *   { id, state: 'running'|'done'|'failed'|'canceled', host, destination,
 *     sessionNames, startedAt, finishedAt, error, cancelRequested,
 *     paused, pausedAt, pausedMs (time spent paused, left out of the copy rate),
 *     items: [{ session, file, size, state, camInfo, destPath, error }],
 *     filesTotal, filesDone, bytesTotal, bytesFinished,
 *     current: { session, file, bytes, size, finished } | null,
 *     copyStartedAt, copiedBytes,
 *     import: { wanted, bin, target, state: 'idle'|'running'|'done'|'error', imported, failed, error } }
 *
 * The import waits for the Resolve project that was open at Start (`target`):
 * the renderer calls runImport() once that project is open again.
 */

const UPDATE_EVERY_MS = 250;
const DEFAULT_BIN = 'FOOTAGE / ATEM';

function createAtemIngestRun({ broadcast, jobsDb = null, ingestSessions, callResolve, log = () => {}, onRunFinished = () => {} }) {
  let run = null;
  let token = null;
  let lastUpdateAt = 0;
  let updateTimer = null;

  function snapshot() {
    return run ? JSON.parse(JSON.stringify(run)) : null;
  }

  function pushUpdate(force = false) {
    if (!run) return;
    const now = Date.now();
    if (!force && now - lastUpdateAt < UPDATE_EVERY_MS) {
      if (!updateTimer) updateTimer = setTimeout(() => { updateTimer = null; pushUpdate(true); }, UPDATE_EVERY_MS);
      return;
    }
    if (updateTimer) { clearTimeout(updateTimer); updateTimer = null; }
    lastUpdateAt = now;
    broadcast('atem-ingest:update', snapshot());
  }

  function itemFor(event) {
    return run.items.find(i => i.session === event.session && i.file === event.file) || null;
  }

  function bumpLogFilesDone(event) {
    if (!jobsDb || event.logId == null) return;
    try {
      const log = jobsDb.listAtemLogs(1, event.session)[0];
      if (log) jobsDb.updateAtemLog(event.logId, { filesDone: log.files_done + 1 });
    } catch (_) {}
  }

  function onProgress(event) {
    if (!run) return;
    const item = event.session ? itemFor(event) : null;
    switch (event.type) {
      case 'file-start':
        run.current = { session: event.session, file: event.file, bytes: 0, size: event.size || 0, finished: false };
        if (item) { item.state = 'downloading'; item.camInfo = event.camInfo || null; }
        break;
      case 'file-bytes':
        if (run.copyStartedAt == null && event.bytes > 0) run.copyStartedAt = Date.now();
        if (Number.isFinite(event.bytesTotal)) run.copiedBytes = event.bytesTotal;
        if (run.current) run.current.bytes = event.bytes;
        break;
      case 'file-done':
      case 'file-skipped':
        run.filesDone += 1;
        run.bytesFinished += item ? (item.size || 0) : 0;
        if (run.current && run.current.file === event.file) run.current.finished = true;
        if (item) {
          item.state = event.type === 'file-skipped' ? 'skipped' : 'done';
          item.camInfo = event.camInfo || item.camInfo;
          item.destPath = event.destPath || null;
        }
        if (jobsDb && event.type === 'file-done') {
          try {
            jobsDb.markAtemFileDone(event.logId, event.file, event.destPath,
              event.camInfo?.camNumber ?? null, event.camInfo?.takeNumber ?? null, event.size ?? 0);
          } catch (_) {}
        }
        bumpLogFilesDone(event);   // skipped = already on disk; counts as done
        break;
      case 'file-error':
        // filesDone counts files processed (the progress line); the summary
        // counts only done + skipped as ingested.
        run.filesDone += 1;
        run.bytesFinished += item ? (item.size || 0) : 0;
        if (run.current && run.current.file === event.file) run.current.finished = true;
        if (item) { item.state = 'error'; item.error = event.error || 'unknown error'; }
        log(`[ATEM] ${event.file} failed: ${event.error || 'unknown error'}`);
        if (jobsDb) { try { jobsDb.markAtemFileFailed(event.logId, event.file, event.error); } catch (_) {} }
        break;
      default:
        return;
    }
    pushUpdate(event.type !== 'file-bytes');
  }

  function finish(state, error, logIds) {
    if (run.paused) { run.pausedMs += Date.now() - run.pausedAt; run.paused = false; run.pausedAt = null; }
    run.state = state;
    run.error = error || null;
    run.finishedAt = Date.now();
    run.current = null;
    for (const name of run.sessionNames) {
      if (!jobsDb || logIds[name] == null) continue;
      try { jobsDb.updateAtemLog(logIds[name], { state: state === 'done' ? 'completed' : state, finishedAt: run.finishedAt, error: run.error }); } catch (_) {}
    }
    log(state === 'done' ? '[ATEM] Ingest finished.' : state === 'canceled' ? '[ATEM] Ingest canceled.' : `[ATEM] Ingest failed: ${run.error || 'unknown error'}`);
    pushUpdate(true);
    try { onRunFinished(snapshot()); } catch (err) { log(`[ATEM] finish hook failed: ${err.message}`); }
  }

  /**
   * sessions: [{ name, ftpVideoPath, files: [{ name, size }], fileCount }], already
   * narrowed to the chosen cameras. importOpts: { wanted, bin, target }.
   */
  function start({ host, sessions, destination, importOpts = {} } = {}) {
    if (run && run.state === 'running') return { ok: false, error: 'An ATEM ingest is already running' };
    if (!host || !sessions?.length || !destination) return { ok: false, error: 'host, sessions, and destination are required' };

    const logIds = {};
    for (const session of sessions) {
      if (!jobsDb) break;
      try { logIds[session.name] = jobsDb.createAtemLog(session.name, host, destination, session.fileCount); }
      catch (err) { log(`[ATEM] ingest log failed for ${session.name}: ${err.message}`); }
    }

    const items = sessions.flatMap(s => s.files.map(f => ({
      session: s.name, file: f.name, size: f.size || 0, state: 'pending', camInfo: null, destPath: null, error: null
    })));
    run = {
      id: `atem-${Date.now()}`,
      state: 'running', host, destination,
      sessionNames: sessions.map(s => s.name),
      startedAt: Date.now(), finishedAt: null, error: null, cancelRequested: false,
      paused: false, pausedAt: null, pausedMs: 0,
      items,
      filesTotal: items.length, filesDone: 0,
      bytesTotal: items.reduce((n, i) => n + i.size, 0), bytesFinished: 0,
      current: null, copyStartedAt: null, copiedBytes: 0,
      import: {
        wanted: !!importOpts.wanted,
        bin: importOpts.bin || DEFAULT_BIN,
        target: importOpts.target || null,
        state: 'idle', imported: 0, failed: 0, error: null
      }
    };
    token = { canceled: false, paused: false, interrupt: null };
    const myRun = run;
    const myToken = token;
    log(`[ATEM] Ingesting ${items.length} file${items.length !== 1 ? 's' : ''} into ${destination}…`);

    Promise.resolve()
      .then(() => ingestSessions(host, 21, sessions, destination, logIds, (e) => { if (run === myRun) onProgress(e); }, myToken))
      .then((result) => {
        if (run !== myRun) return;
        if (result?.ok) finish('done', null, logIds);
        else if (result?.error === 'canceled' || myToken.canceled) finish('canceled', null, logIds);
        else finish('failed', result?.error || 'unknown error', logIds);
      })
      .catch((err) => { if (run === myRun) finish('failed', err?.message || String(err), logIds); });

    pushUpdate(true);
    return { ok: true, run: snapshot() };
  }

  function cancel() {
    if (!run || run.state !== 'running') return { ok: false };
    run.cancelRequested = true;
    if (token) { token.canceled = true; token.paused = false; token.interrupt?.(); }   // stops mid-file
    log('[ATEM] Canceling ingest…');
    pushUpdate(true);
    return { ok: true };
  }

  /** Pause drops the FTP connection; resume reconnects and carries on from the bytes on disk. */
  function pause() {
    if (!run || run.state !== 'running' || run.paused || run.cancelRequested) return { ok: false };
    run.paused = true;
    run.pausedAt = Date.now();
    if (token) { token.paused = true; token.interrupt?.(); }
    log('[ATEM] Ingest paused.');
    pushUpdate(true);
    return { ok: true };
  }
  function resume() {
    if (!run || run.state !== 'running' || !run.paused) return { ok: false };
    run.pausedMs += Date.now() - run.pausedAt;
    run.paused = false;
    run.pausedAt = null;
    if (token) token.paused = false;
    log('[ATEM] Ingest resumed.');
    pushUpdate(true);
    return { ok: true };
  }

  /** Clear a finished run so the overlay starts fresh (not while the import runs). */
  function dismiss() {
    if (run && run.state !== 'running' && run.import.state !== 'running') {
      run = null;
      broadcast('atem-ingest:update', null);   // the Jobs row clears too
    }
    return { ok: true };
  }

  /** Change the import choice after Start (e.g. skip it). */
  function setImport({ wanted } = {}) {
    if (!run || run.import.state !== 'idle') return { ok: false };
    run.import.wanted = !!wanted;
    pushUpdate(true);
    return { ok: true };
  }

  /** Pull the copied clips into Resolve. Only after a clean finish, once. */
  async function runImport() {
    if (!run || run.state !== 'done' || !run.import.wanted || run.import.state !== 'idle') return { ok: false };
    const myRun = run;
    const files = run.items
      .filter(i => (i.state === 'done' || i.state === 'skipped') && i.destPath)
      .map(i => ({ local_path: i.destPath, session: i.session, cam_number: i.camInfo?.camNumber ?? null }));
    if (files.length === 0) {
      run.import.state = 'done';
      pushUpdate(true);
      return { ok: true };
    }
    run.import.state = 'running';
    pushUpdate(true);
    log(`[ATEM] Importing ${files.length} clip(s) into Resolve: ${run.import.bin}…`);
    try {
      const res = await callResolve({
        cmd: 'import_media',
        parent_bin: myRun.import.bin,
        files,
        ...(myRun.import.target ? { expect_project: myRun.import.target } : {})   // the helper refuses any other open project
      });
      if (res && res.ok === false) throw res;
      const data = res?.data || {};
      myRun.import.state = 'done';
      myRun.import.imported = data.imported ?? 0;
      myRun.import.failed = data.failed ?? 0;
      log(`[ATEM] Resolve import: ${myRun.import.imported} clip(s) into ${myRun.import.bin}` +
        (myRun.import.failed ? ` · ${myRun.import.failed} failed` : ''));
    } catch (err) {
      const e = err?.error ?? err;
      const msg = e?.message || (typeof e === 'string' ? e : '') || 'import failed';
      myRun.import.state = 'error';
      myRun.import.error = String(msg);
      log(`[ATEM] Resolve import failed: ${msg}`);
    }
    if (run === myRun) pushUpdate(true);
    return { ok: myRun.import.state === 'done' };
  }

  return { start, cancel, pause, resume, dismiss, setImport, runImport, snapshot };
}

module.exports = { createAtemIngestRun };
