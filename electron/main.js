const { app, BrowserWindow, Menu, dialog, ipcMain, screen, shell, Tray, nativeImage, utilityProcess, Notification, globalShortcut } = require('electron');
const fs = require('fs');
const os = require('os');
const { spawn, execFile } = require('child_process');
const path = require('path');
const readline = require('readline');
const {
  misspellings,
  suggestions,
  listAllowlist,
  addAllowWord,
  removeAllowWord
} = require('./spellcheck');
const { LposClient } = require('./workers/lpos_client');
const { JobsDb } = require('./store/jobs-db');
const { listSessions: atemListSessions, ingestSessions: atemIngestSessions } = require('./workers/atem_ftp');
const { createCardIngest } = require('./workers/card_ingest');
const { createAtemIngestRun } = require('./workers/atem_ingest_run');
const { createCutThrough } = require('./workers/cut_through');
const { createGraphics } = require('./workers/graphics');
const {
  WORKERS,
  RetryableError,
  normalizeError,
  toRequestEnvelope,
  validateRequestEnvelope,
  toWorkerWireMessage,
  normalizeResponseEnvelope
} = require('./orchestrator/contracts');
const { JobEngine } = require('./orchestrator/job_engine');
const { RecipeCatalog } = require('./orchestrator/recipes');
const { ControlPlane } = require('./orchestrator/control_plane');

let ffmpegPath = '';
try {
  ffmpegPath = require('ffmpeg-static') || '';
} catch (_error) {
  ffmpegPath = '';
}

// When packaged, app code runs from inside app.asar. Python cannot import modules
// from inside an asar archive, and ffmpeg-static's binary lives in app.asar.unpacked
// (see "asarUnpack" / "extraResources" in package.json build config). Resolve both
// against their real on-disk locations so the helper workers spawn in a packaged build.
if (ffmpegPath && app.isPackaged) {
  ffmpegPath = ffmpegPath.replace('app.asar', 'app.asar.unpacked');
}
// Directory that contains the `helper/` Python package. In dev it's the project
// root; when packaged, helper/ is shipped unpacked as an extraResource under
// resourcesPath, so `python -m helper.<worker>` resolves with cwd = HELPER_ROOT.
const HELPER_ROOT = app.isPackaged ? process.resourcesPath : path.join(__dirname, '..');

const HEALTH_INTERVAL_MS = 10000;
const PING_TIMEOUT_MS = 3000;
// Consecutive missed health-check pings before an otherwise-idle worker is
// treated as hung and restarted. The Python workers are single-threaded —
// they read one command from stdin, run it to completion, then read the next.
// A slow Resolve op (connect/render/export) or a GIL-holding poll in the
// background _monitor_resolve thread can delay a single ping by >PING_TIMEOUT_MS
// without the worker being dead. SIGTERMing on the first miss was the root
// cause of the constant Resolve disconnect/restart loop; tolerating a few
// consecutive misses (≈MAX_MISSED_PINGS × HEALTH_INTERVAL_MS of true silence)
// only kills a genuinely wedged, idle worker.
const MAX_MISSED_PINGS = 3;
const RESTART_BACKOFF_MS = [500, 1000, 2000, 5000, 10000];
// When the Resolve worker is in a known-bad crash loop (access-violation on
// import, or repeated sub-2s deaths) we still want to keep retrying in case
// the user fixes the underlying issue (toggles external scripting, opens
// Resolve, etc.), but every-10-seconds restart spam drowns out the advisory
// in the console. Slow-poll instead.
const RESOLVE_ADVISORY_RETRY_MS = 30000;
// Windows access-violation exit code = 0xC0000005. python_get_resolve loads
// fusionscript.dll successfully (we see "available (bundled)" in stderr) but
// then segfaults inside the first GetResolve() call — classic signature of
// External Scripting being set to None in Resolve Preferences, or of the
// free (non-Studio) build of Resolve being installed (no scripting endpoint).
const WIN_ACCESS_VIOLATION_EXIT = 3221225477;
// Worker uptime below this is treated as "didn't really start" for crash-loop
// detection. Healthy startup → CONNECTED takes well over a second on a cold
// Resolve, so this only catches the immediate-crash case.
const FAST_CRASH_UPTIME_MS = 2000;
const FAST_CRASH_THRESHOLD = 2;
// If the initial connect hasn't produced CONNECTED within this window, check
// for a duplicate Resolve.exe. A lingering half-closed Resolve process makes
// scriptapp('Resolve') block forever (log stops at "Loaded fusionscript").
// We only warn — EditPanel can't tell which process is the stale one, and
// killing the wrong one would take down the user's live session/render.
const RESOLVE_ATTACH_WATCHDOG_MS = 5000;
const LPOS_DEFAULT_BASE_URL = 'https://lpos.leaderpass.com';
// PYTHON_CMD — bundled Python 3.10 on packaged Windows builds by default.
// The bundled copy guarantees a known-good interpreter on machines where
// no suitable system Python is installed (LP3-class machines).
//
// Some machines have a Resolve version whose fusionscript.dll was compiled
// against a different Python (e.g. 3.6 or 3.9) and will AV with the
// bundled 3.10. For those machines, set useSystemPython: true in
// preferences.json (Settings → Python → "Use system Python") to fall back
// to whatever `python` is on PATH — the version that was working before
// the bundled-Python change.
//
// Dev DOES NOT use the vendor/ copy by default. Set EP_USE_VENDOR_PYTHON=1
// to opt-in.
const PYTHON_CMD = (() => {
  if (process.platform !== 'win32') return 'python3';
  if (app.isPackaged) {
    // Check preferences.json early (synchronous read) for the per-machine
    // useSystemPython flag. Fall back gracefully if the file isn't readable.
    const prefsPath = path.join(app.getPath('userData'), 'preferences.json');
    let useSystemPython = false;
    try {
      const raw = fs.readFileSync(prefsPath, 'utf8');
      useSystemPython = Boolean(JSON.parse(raw).useSystemPython);
    } catch (_) { /* file absent or unparseable — default to bundled */ }
    if (useSystemPython) return 'python';
    return path.join(process.resourcesPath, 'python', 'python.exe');
  }
  if (process.env.EP_USE_VENDOR_PYTHON === '1') {
    const vendor = path.join(__dirname, '..', 'vendor', 'python-win32', 'python.exe');
    if (fs.existsSync(vendor)) return vendor;
  }
  return 'python';
})();
const EP_LINK_SCHEME = 'lpos-editpanel';
const EP_LINK_CALLBACK = `${EP_LINK_SCHEME}://callback`;

let win;
let tray = null;
let isQuitting = false;
let healthTimer = null;
let jobEngine = null;
let recipeCatalog = null;
let controlPlane = null;
let lposClient = null;
let lposHeartbeatTimer = null;
let jobsDb = null;
let atemRun = null;         // ATEM ingest run (workers/atem_ingest_run.js)
let cardIngest = null;      // camera card ingest (workers/card_ingest.js)
let graphics = null; // Graphics: Remotion overlays — see workers/graphics.js
let cutThrough = null; // Cut-through (beta) orchestrator — see workers/cut_through.js
let resolveAutoConnectDone = false; // attempt auto-connect once per app session only
let pendingEpLinkUrl = null; // captured before whenReady if the OS hands us a callback URL at cold start

// Resolve connection state — updated by worker events, read by heartbeat
let resolveConnected = false;
let resolveProject = '';
let resolveTimeline = '';

const workers = {
  [WORKERS.resolve]: createWorkerState(WORKERS.resolve, {
    command: PYTHON_CMD,
    args: ['-m', 'helper.resolve_worker'],
    cwd: HELPER_ROOT,
    env: {
      ...process.env,
      ...(ffmpegPath ? { FFMPEG_PATH: ffmpegPath } : {}),
      // Where the resolve worker saves per-project timeline indexes
      // (helper/timeline_index.py).
      EDITPANEL_DATA_DIR: app.getPath('userData')
    }
  }),
  [WORKERS.media]: createWorkerState(WORKERS.media, {
    command: PYTHON_CMD,
    args: ['-m', 'helper.media_worker'],
    cwd: HELPER_ROOT,
    env: {
      ...process.env,
      ...(ffmpegPath ? { FFMPEG_PATH: ffmpegPath } : {})
    }
  }),
  // platform worker removed — editpanel uploads only to LPOS, never Frame.io directly
};

// ─── Phase 5c.3 helpers: format LPOS comments for the sync_comment_markers
// helper. Lives at module scope so the IPC handler stays focused on
// orchestration. Schema match: LPOS EP comments route → target_comment
// (sync_comment_markers.py).
function _formatHMS(seconds) {
  const total = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(total / 60);
  const ss = total % 60;
  return `${m}:${ss.toString().padStart(2, '0')}`;
}

/**
 * True when a comment came from a cut other than the one currently tethered to
 * this timeline — either an older version of the asset (LPOS tells us via
 * `isCurrentVersion`) or an older LPOS asset rendered from the same timeline.
 * Defensive against an older LPOS that doesn't send `isCurrentVersion`: absent
 * means "don't claim it's old".
 */
function _isOlderCutComment(comment, primaryAssetId) {
  if (!comment) return false;
  if (comment.isCurrentVersion === false) return true;
  return Boolean(primaryAssetId && comment.sourceAssetId && comment.sourceAssetId !== primaryAssetId);
}

function _formatTargetComment(comment, primaryAssetId) {
  // General comments have a null timestamp — they can't be anchored to a
  // timeline frame, so skip them entirely (orchestrator counts these separately
  // so the editor sees they exist but weren't placed).
  if (typeof comment?.timestamp !== 'number') return null;
  // `id` is the stable LPOS comment_id — the marker tag (custom_data
  // `lpos:{id}`). Never tag a marker with null/undefined.
  if (!comment.id) return null;

  // ASCII-only name. Resolve's marker UI renders multibyte sequences as Latin-1
  // (the leading UTF-8 C2 byte shows as "Â", so "·" became "Â·"). 5c.8 fix:
  // separator is " - " — no UTF-8 punctuation in the marker name.
  const author = comment.authorName || 'Unknown';
  // Mark notes that came from a superseded cut. Since the pull now reaches
  // across every version and every asset behind a timeline, the editor needs to
  // see at a glance that a marker may already have been actioned in a later
  // render. ASCII only — see the note above about Resolve's marker UI.
  const olderCut = _isOlderCutComment(comment, primaryAssetId);
  const versionTag = olderCut
    ? (typeof comment.versionNumber === 'number' ? ` [v${comment.versionNumber}]` : ' [older cut]')
    : '';
  const name = `${author} - ${_formatHMS(comment.timestamp)}${versionTag}`;

  let note = comment.text || '';
  const replies = Array.isArray(comment.replies) ? comment.replies : [];
  for (const reply of replies) {
    note += `\n  ↳ ${reply.authorName || 'Unknown'}: ${reply.text || ''}`;
  }

  return {
    // LPOS comment_id — the marker tag (lpos:{...}).
    commentId: comment.id,
    // Pre-2026-10-02 markers were tagged frameio:{...}; the sync helper uses
    // this to re-tag them in place rather than placing a duplicate.
    legacyCommentId: comment.frameioCommentId || null,
    timestamp_s: comment.timestamp,
    duration_s: typeof comment.duration === 'number' ? comment.duration : null,
    name,
    note,
    // Report-only provenance — the resolve worker ignores unknown keys.
    versionNumber: typeof comment.versionNumber === 'number' ? comment.versionNumber : null,
    olderCut,
  };
}

function createWorkerState(name, spawnConfig) {
  return {
    name,
    spawnConfig,
    proc: null,
    reader: null,
    pending: new Map(),
    healthy: false,
    isUnavailableBroadcasted: false,
    crashCount: 0,
    missedPings: 0,
    restartTimer: null,
    startedAt: 0,
    stopping: false,
    // Sticky advisory state (resolve worker only today). When set, the
    // restart scheduler slow-polls and the renderer shows a banner with
    // an actionable fix instead of just logging WORKER_UNAVAILABLE noise.
    advisoryActive: false,
    advisoryCode: null
  };
}

function broadcastWorkerStatus(workerName, status) {
  const payload = {
    event: 'status',
    worker: workerName,
    ok: status === 'available',
    code: status === 'available' ? 'WORKER_AVAILABLE' : 'WORKER_UNAVAILABLE',
    data: { worker: workerName },
    error: status === 'available' ? null : `${workerName} worker unavailable`
  };

  BrowserWindow.getAllWindows().forEach(w => {
    w.webContents.send('worker-event', {
      type: 'status',
      worker: workerName,
      code: payload.code,
      data: payload.data,
      error: payload.error,
      metrics: {}
    });
    if (workerName !== WORKERS.media) {
      w.webContents.send('resolve-status', payload);
    }
    w.webContents.send('helper-status', payload);
    if (status === 'unavailable') {
      w.webContents.send('helper-message', `${workerName} worker unavailable`);
    }
  });
}

function flushPendingWithError(state, message) {
  for (const [id, request] of state.pending.entries()) {
    const payload = {
      id,
      ok: false,
      data: null,
      error: normalizeError(new RetryableError(message)),
      metrics: {}
    };
    if (request.event) {
      request.event.reply('helper-response', payload);
    } else if (request.reject) {
      request.reject(payload);
    }
    state.pending.delete(id);
  }
}

function markUnavailable(state, reason) {
  if (!state.healthy && state.isUnavailableBroadcasted) {
    return;
  }
  state.healthy = false;
  state.isUnavailableBroadcasted = true;
  flushPendingWithError(state, reason);
  broadcastWorkerStatus(state.name, 'unavailable');
}

function handleWorkerLine(state, line) {
  let parsed;
  try {
    parsed = JSON.parse(line);
  } catch (_error) {
    parsed = { ok: false, error: 'invalid response' };
  }

  const requestId = parsed && parsed.id ? parsed.id : null;
  const pendingRequest = requestId ? state.pending.get(requestId) : null;
  const normalized = normalizeResponseEnvelope(
    parsed,
    requestId || undefined,
    pendingRequest ? pendingRequest.startedAt : undefined
  );

  if (normalized.kind === 'event') {
    const eventName = normalized.envelope.event;
    if (eventName === 'message') {
      const eventMessage = typeof normalized.envelope.message === 'string'
        ? normalized.envelope.message
        : String(normalized.envelope.message || normalized.envelope.data || '');
      const logEvent = {
        type: 'log',
        worker: state.name,
        trace_id: normalized.envelope.trace_id,
        message: eventMessage,
        metrics: normalized.envelope.metrics
      };
      // Cut-through steps run pipeline scripts in this worker; their prints arrive as
      // log events tagged with the step's trace id.
      if (cutThrough) cutThrough.onWorkerLog(normalized.envelope.trace_id, eventMessage);
      BrowserWindow.getAllWindows().forEach(w => {
        w.webContents.send('worker-event', logEvent);       // the Console prints it as "[worker] line"
      });
      return;
    }

    // Track Resolve connection state so the heartbeat can report it
    if (state.name === WORKERS.resolve) {
      const code = normalized.envelope.code;
      if (code === 'CONNECTED') {
        resolveConnected = true;
        resolveProject = normalized.envelope.data?.project || '';
        resolveTimeline = normalized.envelope.data?.timeline || '';
        state.connectedAt = Date.now();
        // Whatever advisory was up (scripting unreachable, crash loop) is
        // by definition resolved — we just got a healthy attach.
        clearResolveAdvisory(state);
        // CONNECTED also fires on project/timeline change, so an export
        // waiting for its Resolve project resumes as soon as it's opened.
        maybeResumeExports();
      } else if (code === 'DISCONNECTED') {
        resolveConnected = false;
        resolveProject = '';
        resolveTimeline = '';
      } else if (code === 'CONTEXT_UPDATE' && normalized.envelope.data) {
        resolveProject = normalized.envelope.data.project || resolveProject;
        resolveTimeline = normalized.envelope.data.timeline || resolveTimeline;
      }
      if (cutThrough && resolveProject) cutThrough.onProject(resolveProject);
      if (graphics && resolveProject) graphics.onProject(resolveProject);
    }

    BrowserWindow.getAllWindows().forEach(w => {
      w.webContents.send('worker-event', {
        type: eventName === 'status' ? 'status' : 'progress',
        worker: state.name,
        trace_id: normalized.envelope.trace_id,
        code: normalized.envelope.code,
        data: normalized.envelope.data,
        error: normalized.envelope.error,
        metrics: normalized.envelope.metrics
      });
      w.webContents.send('helper-status', {
        event: 'status',
        worker: state.name,
        ok: !normalized.envelope.error,
        code: normalized.envelope.code,
        data: normalized.envelope.data,
        error: normalized.envelope.error
      });
      if (state.name !== WORKERS.media) {
        w.webContents.send('resolve-status', normalized.envelope);
      }
    });
    return;
  }

  const request = normalized.envelope.id ? state.pending.get(normalized.envelope.id) : null;
  if (!request) {
    return;
  }
  state.pending.delete(normalized.envelope.id);

  // Surface slow worker commands in the Console. The workers are
  // single-threaded, so one slow command delays everything queued behind it;
  // this makes that visible instead of a silent "Checking…".
  const elapsedMs = request.startedAt ? Date.now() - request.startedAt : 0;
  if (elapsedMs >= SLOW_WORKER_CMD_MS) {
    const line = `[${state.name}] ${request.cmd || 'command'} took ${(elapsedMs / 1000).toFixed(1)}s (${state.pending.size} still queued)`;
    console.warn(line);
    BrowserWindow.getAllWindows().forEach(w => w.webContents.send('helper-message', line));
  }

  const response = {
    // Echo the correlation id so the renderer's `leaderpassAPI.call` can match
    // this response to the right in-flight promise (see preload.js).
    id: normalized.envelope.id,
    ok: normalized.envelope.ok,
    data: normalized.envelope.data,
    error: normalized.envelope.error,
    metrics: normalized.envelope.metrics
  };

  if (request.event) {
    request.event.reply('helper-response', response);
    return;
  }

  if (response.ok) {
    request.resolve(response);
  } else {
    request.reject(response);
  }
}

function scheduleWorkerRestart(state, reason) {
  if (state.restartTimer) {
    return;
  }
  // Slow-poll while an actionable advisory is displayed (e.g. Resolve external
  // scripting disabled). The user needs to fix the host-side issue; spamming
  // restart attempts every 10s buries the advisory and burns CPU for nothing.
  const idx = Math.min(state.crashCount, RESTART_BACKOFF_MS.length - 1);
  const delay = state.advisoryActive ? RESOLVE_ADVISORY_RETRY_MS : RESTART_BACKOFF_MS[idx];
  state.crashCount += 1;
  state.restartTimer = setTimeout(() => {
    state.restartTimer = null;
    startWorker(state);
  }, delay);
  console.warn(`${state.name} worker restart in ${delay}ms (${reason})`);
}

// Emit a user-facing advisory describing a known Resolve-worker failure mode
// and a concrete fix. Goes to both the slideout console (helper-message) and
// a dedicated channel the renderer uses to render a persistent banner.
// Idempotent per advisory.code so we don't spam during the slow-poll retry.
// The machine's current problem for LPOS /editing ({ severity, text, at }), sent with the heartbeat.
let lastProblem = null;

function emitResolveAdvisory(state, advisory) {
  if (state.advisoryActive && state.advisoryCode === advisory.code) {
    return;
  }
  state.advisoryActive = true;
  state.advisoryCode = advisory.code;
  // LPOS /editing: an Activity line and the machine row's problem until Resolve reconnects
  lastProblem = { severity: 'bad', text: advisory.title, at: new Date().toISOString() };
  if (jobsDb) jobsDb.emitEvent('resolve.crashed', { title: advisory.title, details: { code: advisory.code } });
  const payload = {
    code: advisory.code,
    title: advisory.title,
    body: advisory.body,
    hint: advisory.hint || null,
    at: Date.now()
  };
  BrowserWindow.getAllWindows().forEach(w => {
    w.webContents.send('resolve-advisory', payload);
    w.webContents.send('helper-message', `[resolve] ⚠ ${advisory.title} — ${advisory.body}`);
    if (advisory.hint) {
      w.webContents.send('helper-message', `[resolve] → ${advisory.hint}`);
    }
  });
}

function clearResolveAdvisory(state) {
  if (!state.advisoryActive) return;
  lastProblem = null;
  state.advisoryActive = false;
  state.advisoryCode = null;
  BrowserWindow.getAllWindows().forEach(w => {
    w.webContents.send('resolve-advisory', null);
  });
}

// Inspect a resolve-worker exit and surface a targeted advisory when the
// signature matches a known failure mode. Returns true if an advisory was
// emitted (caller can use it to know it's already explained the problem).
function checkResolveWorkerExitForAdvisory(state, code, uptimeMs) {
  if (state.name !== WORKERS.resolve) return false;

  // 1) Windows access-violation during GetResolve(). On a Studio host where
  //    external scripting is *enabled* and Resolve is open, GetResolve()
  //    returns a handle without crashing. A segfault here means the scripting
  //    endpoint isn't reachable — either the prefs flag is off, or the host
  //    is the free build (which lacks the endpoint entirely).
  if (process.platform === 'win32' && code === WIN_ACCESS_VIOLATION_EXIT) {
    emitResolveAdvisory(state, {
      code: 'RESOLVE_SCRIPTING_UNREACHABLE',
      title: "Can't reach DaVinci Resolve's scripting endpoint",
      body: "The Resolve helper crashed on startup (Windows access violation). This usually means external scripting is disabled in Resolve, or the installed build is Resolve free (Studio is required).",
      hint: "In Resolve: Preferences → System → General → \"External scripting using\" → set to Local, then click Reconnect. Confirm Help → About says \"DaVinci Resolve Studio\"."
    });
    return true;
  }

  // 2) Repeated immediate crashes without a clean exit code we recognise.
  //    Catches Mac/Linux variants of the same problem and any non-AV crash
  //    pattern we haven't classified yet.
  if (uptimeMs < FAST_CRASH_UPTIME_MS && state.crashCount >= FAST_CRASH_THRESHOLD) {
    emitResolveAdvisory(state, {
      code: 'RESOLVE_WORKER_CRASH_LOOP',
      title: 'Resolve helper keeps crashing on startup',
      body: `The helper has died ${state.crashCount} times in under ${Math.round(FAST_CRASH_UPTIME_MS / 1000)}s. The scripting bridge to Resolve isn't responding.`,
      hint: "Check that DaVinci Resolve Studio is open, and Preferences → System → General → \"External scripting using\" is set to Local. Then click Reconnect."
    });
    return true;
  }

  return false;
}

// Windows only: number of running Resolve.exe processes, or null if unknown.
function countResolveProcesses() {
  return new Promise(resolve => {
    if (process.platform !== 'win32') return resolve(null);
    execFile('tasklist', ['/FI', 'IMAGENAME eq Resolve.exe', '/FO', 'CSV', '/NH'],
      { windowsHide: true, timeout: 5000 },
      (err, stdout) => {
        if (err) return resolve(null);
        resolve(String(stdout).split(/\r?\n/).filter(l => /^"Resolve\.exe"/i.test(l)).length);
      });
  });
}

function startResolveAttachWatchdog(state) {
  const proc = state.proc;
  setTimeout(async () => {
    if (state.proc !== proc || state.connectedAt) return;
    const count = await countResolveProcesses();
    if (count === null || count < 2) return;
    if (state.proc !== proc || state.connectedAt) return;
    emitResolveAdvisory(state, {
      code: 'RESOLVE_DUPLICATE_PROCESS',
      title: 'Hey! You have an extra Resolve process running. End it and restart.',
      body: ''
    });
  }, RESOLVE_ATTACH_WATCHDOG_MS);
}

function startWorker(state) {
  if (state.proc) {
    return;
  }
  const { command, args, cwd, env } = state.spawnConfig;
  state.stopping = false;
  // Pipe stderr (was 'inherit') so Python tracebacks, logger output, and
  // any pre-SIGTERM clues are visible inside the app's SlideoutConsole.
  // Without this, workers dying mid-flight produce silence in the UI and
  // diagnostics require tailing the terminal that launched Electron.
  state.proc = spawn(command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd,
    // UTF-8 pipes: Windows' default (cp1252) can't write "✓ ✗ —", and one such character in a
    // reply killed the Resolve worker (Cut-through build, 2026-11-05) — main reads lines as UTF-8
    env: { ...(env || process.env), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  });
  state.startedAt = Date.now();
  state.connectedAt = null;

  state.reader = readline.createInterface({ input: state.proc.stdout });
  state.reader.on('line', line => {
    try {
      handleWorkerLine(state, line);
    } catch (err) {
      console.error(`Error processing ${state.name} worker output:`, err);
    }
  });

  state.stderrReader = readline.createInterface({ input: state.proc.stderr });
  state.stderrReader.on('line', line => {
    if (!line) return;
    // Mirror to terminal so existing log capture keeps working
    console.error(`[${state.name}:stderr] ${line}`);
    // Surface in the renderer so connection issues are debuggable in-app
    BrowserWindow.getAllWindows().forEach(w => {
      w.webContents.send('helper-message', `[${state.name}:stderr] ${line}`);
    });
  });

  // Suppress stdin write errors. When we try to send a command to a worker that
  // has already exited, stdin.write() fails and Node.js emits an 'error' event
  // on the Writable stream. Without a listener this becomes an uncaught exception
  // in the Electron main process — which breaks ALL child process pipes at once,
  // causing every worker to die and restart in an infinite 500 ms loop.
  state.proc.stdin.on('error', () => {});

  state.proc.on('error', (err) => {
    console.error(`${state.name} worker spawn error:`, err.message);
    markUnavailable(state, `${state.name} worker failed to start: ${err.message}`);
    state.proc = null;
    if (!state.stopping) {
      scheduleWorkerRestart(state, `spawn error: ${err.message}`);
    }
  });

  state.proc.on('spawn', () => {
    state.healthy = true;
    state.isUnavailableBroadcasted = false;
    state.crashCount = 0;
    state.missedPings = 0;
    broadcastWorkerStatus(state.name, 'available');
    // Auto-connect Resolve once per app session (not on every worker restart).
    // The manual reconnect path (Offline chip → resolve:reconnect IPC) resets
    // resolveAutoConnectDone before killing the worker, so the next spawn
    // re-triggers this auto-connect against a fresh Python process. That's
    // intentional — DaVinciResolveScript's native module can cache a failed
    // attach in-process, so retrying connect in the same worker is useless.
    // sendWorkerRequest can throw synchronously if the proc dies in the 500ms
    // window, so we wrap in try-catch to prevent a main-process crash dialog.
    if (state.name === WORKERS.resolve && !resolveAutoConnectDone) {
      resolveAutoConnectDone = true;
      setTimeout(() => {
        try {
          sendWorkerRequest({ cmd: 'connect' }, WORKERS.resolve).catch(() => {});
          startResolveAttachWatchdog(state);
        } catch (_) {}
      }, 500);
    }
  });

  state.proc.on('exit', (code, signal) => {
    const exitInfo = signal ? `signal=${signal}` : `code=${code ?? '?'}`;
    const uptimeMs = state.startedAt ? Date.now() - state.startedAt : 0;
    BrowserWindow.getAllWindows().forEach(w => {
      w.webContents.send('helper-message', `[${state.name}] process exited (${exitInfo})`);
    });
    const wasStopping = state.stopping;
    state.proc = null;
    if (state.reader) {
      state.reader.close();
      state.reader = null;
    }
    markUnavailable(state, `${state.name} worker process exited`);
    if (state.stderrReader) {
      state.stderrReader.close();
      state.stderrReader = null;
    }
    if (!wasStopping) {
      // Classify the exit before scheduling a restart so the advisory flag
      // is set in time for scheduleWorkerRestart to pick the slow-poll delay.
      checkResolveWorkerExitForAdvisory(state, code, uptimeMs);
      scheduleWorkerRestart(state, `worker exited (${exitInfo})`);
    }
  });
}

function stopWorker(state) {
  if (state.restartTimer) {
    clearTimeout(state.restartTimer);
    state.restartTimer = null;
  }
  if (state.proc) {
    state.stopping = true;
    state.proc.kill('SIGTERM');
    state.proc = null;
  }
  if (state.reader) {
    state.reader.close();
    state.reader = null;
  }
  if (state.stderrReader) {
    state.stderrReader.close();
    state.stderrReader = null;
  }
}

function sendWorkerRequest(rawPayload, explicitWorker, event = null) {
  const envelope = toRequestEnvelope(rawPayload, explicitWorker);
  validateRequestEnvelope(envelope);

  const state = workers[envelope.worker];
  if (!state || !state.proc || !state.proc.stdin || state.proc.killed) {
    throw new RetryableError(`${envelope.worker} worker not running`);
  }

  const wireMessage = toWorkerWireMessage(envelope);

  return new Promise((resolve, reject) => {
    state.pending.set(envelope.id, {
      event,
      resolve,
      reject,
      cmd: envelope.cmd,
      startedAt: Date.now(),
      traceId: envelope.trace_id
    });
    state.proc.stdin.write(`${wireMessage}\n`);
  });
}

async function healthCheckWorker(state) {
  if (!state.proc || !state.healthy) {
    return;
  }

  try {
    await Promise.race([
      sendWorkerRequest({ cmd: 'ping' }, state.name),
      new Promise((_, reject) => setTimeout(() => reject(new Error('ping timeout')), PING_TIMEOUT_MS))
    ]);
    state.missedPings = 0;
  } catch (_error) {
    if (!state.proc) {
      markUnavailable(state, `${state.name} worker health check failed`);
      return;
    }

    // A real command (connect/render/export/bins) blocks the worker's
    // single-threaded stdin loop, so the queued ping legitimately can't be
    // answered until that work finishes. That's a busy worker, not a dead
    // one — don't accrue a strike. The queued ping resolves harmlessly once
    // the command completes. Long-running jobs are independently watched by
    // the JobEngine's forceKillWorker path.
    const hasInflightCommand = [...state.pending.values()].some(p => p.cmd && p.cmd !== 'ping');
    if (hasInflightCommand) {
      state.missedPings = 0;
      return;
    }

    // Idle worker that won't answer ping — likely a transient GIL stall in
    // the background monitor poll. Tolerate a few in a row before restarting.
    state.missedPings += 1;
    if (state.missedPings < MAX_MISSED_PINGS) {
      return;
    }
    state.missedPings = 0;
    console.warn(`${state.name} worker unresponsive after ${MAX_MISSED_PINGS} consecutive pings — restarting`);
    state.proc.kill('SIGTERM');
  }
}

function startHealthChecks() {
  if (healthTimer) {
    clearInterval(healthTimer);
  }
  healthTimer = setInterval(() => {
    Object.values(workers).forEach(state => {
      healthCheckWorker(state);
    });
  }, HEALTH_INTERVAL_MS);
}

function spawnResolveWorker() {
  startWorker(workers[WORKERS.resolve]);
}

function spawnMediaWorker() {
  startWorker(workers[WORKERS.media]);
}

function restartMediaWorker(reason = 'media worker restart requested') {
  const state = workers[WORKERS.media];
  if (state.proc) {
    state.stopping = true;
    state.proc.kill('SIGTERM');
  }
  flushPendingWithError(state, reason);
  startWorker(state);
}

function createTray() {
  const iconPath = path.join(__dirname, '..', 'assets', 'tray-icon.png');
  let icon;
  try {
    icon = nativeImage.createFromPath(iconPath);
    if (process.platform === 'darwin') {
      icon.setTemplateImage(true);
    }
  } catch (_err) {
    icon = nativeImage.createEmpty();
  }

  tray = new Tray(icon);
  tray.setToolTip('EditPanel');

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show EditPanel',
      click: () => {
        if (win) {
          win.show();
          win.focus();
        } else {
          createWindow();
        }
      }
    },
    { type: 'separator' },
    {
      label: 'Quit EditPanel',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);

  tray.on('click', () => {
    if (win) {
      win.show();
      win.focus();
    } else {
      createWindow();
    }
  });
}

// ── Window anchor state ───────────────────────────────────────────────
//
// "Anchor" mode docks the window to the right edge of the current display,
// flips it to always-on-top, and (on macOS) makes it visible across fullscreen
// spaces — turning the app into a persistent side-panel the editor can monitor
// while working in Resolve. Three pieces of state we care about:
//
//   isAnchored          — current mode flag, also broadcast to the renderer
//                         so the gold button can render active/inactive.
//   preAnchorBounds     — the {x,y,width,height} we restore to on un-anchor.
//                         Captured at the moment of toggle-on, NOT later, so
//                         user resizes while anchored don't overwrite it.
//   anchoredWidthOverride — user-edge-drag width while anchored. Defaults to
//                           DEFAULT_ANCHORED_WIDTH; persisted so the next
//                           anchor lands at whatever width they last set.
//
// Hard minimums (NORMAL_MIN_*) are restored on un-anchor; while anchored we
// drop to ANCHORED_MIN_* so the right-edge column can be narrow.
const DEFAULT_ANCHORED_WIDTH = 460;
const NORMAL_MIN_WIDTH  = 980;
const NORMAL_MIN_HEIGHT = 700;
const ANCHORED_MIN_WIDTH  = 360;
const ANCHORED_MIN_HEIGHT = 600;

let isAnchored = false;
let preAnchorBounds = null;
let anchoredWidthOverride = null;
let anchorResizeDebounce = null; // debounce persistence of edge-drag width

function getAnchoredWidth() {
  const w = Number(anchoredWidthOverride);
  if (!Number.isFinite(w) || w < ANCHORED_MIN_WIDTH) return DEFAULT_ANCHORED_WIDTH;
  return Math.round(w);
}

function broadcastAnchorState() {
  const payload = { isAnchored, anchoredWidth: getAnchoredWidth() };
  BrowserWindow.getAllWindows().forEach(w => w.webContents.send('anchor-state', payload));
}

function applyAnchorPosition() {
  if (!win || win.isDestroyed()) return;
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds) || screen.getPrimaryDisplay();
  const area = display.workArea || { x: 0, y: 0, width: 1440, height: 900 };
  const width = Math.min(getAnchoredWidth(), area.width);
  const height = area.height;
  const x = area.x + area.width - width;
  const y = area.y;
  win.setBounds({ x, y, width, height });
}

function enableAnchor() {
  if (!win || win.isDestroyed() || isAnchored) return;
  // Snapshot the pre-anchor geometry so we can restore on un-anchor.
  preAnchorBounds = win.getBounds();
  isAnchored = true;
  // Drop the minimum size BEFORE resizing — Electron clamps to the current
  // minimum, so a 460px target gets bumped to 980px without this step.
  win.setMinimumSize(ANCHORED_MIN_WIDTH, ANCHORED_MIN_HEIGHT);
  applyAnchorPosition();
  win.setAlwaysOnTop(true, 'floating');
  // macOS-only: keep the window visible while another app is in fullscreen.
  // This is the actual point of the feature — without it the panel disappears
  // the moment the editor goes fullscreen in Resolve. No-op on Windows/Linux.
  try {
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  } catch (_err) { /* not all platforms support the options arg */ }
  broadcastAnchorState();
  persistAnchorState();
}

function disableAnchor() {
  if (!win || win.isDestroyed() || !isAnchored) return;
  isAnchored = false;
  win.setAlwaysOnTop(false);
  try {
    win.setVisibleOnAllWorkspaces(false);
  } catch (_err) { /* no-op on platforms that don't support it */ }
  // Restore minimum BEFORE re-applying bounds, same clamp reason as enable.
  win.setMinimumSize(NORMAL_MIN_WIDTH, NORMAL_MIN_HEIGHT);
  if (preAnchorBounds) {
    win.setBounds(preAnchorBounds);
    preAnchorBounds = null;
  }
  broadcastAnchorState();
  persistAnchorState();
}

function persistAnchorState() {
  if (!controlPlane) return;
  try {
    controlPlane.setPreferences({
      window_anchored: isAnchored,
      window_anchored_width: getAnchoredWidth()
    });
  } catch (_err) { /* persistence is best-effort; UI state is the source of truth */ }
}

function createWindow() {
  const primaryDisplay = screen.getPrimaryDisplay();
  const workAreaSize = primaryDisplay?.workAreaSize || { width: 1440, height: 900 };
  const width = Math.max(1100, Math.min(1440, Math.round(workAreaSize.width * 0.72)));
  const height = Math.max(760, Math.min(960, Math.round(workAreaSize.height * 0.82)));

  win = new BrowserWindow({
    width,
    height,
    minWidth: NORMAL_MIN_WIDTH,
    minHeight: NORMAL_MIN_HEIGHT,
    frame: false,          // remove OS title bar and traffic-light buttons
    // When anchored, the editor mouses over from Resolve to click the panel.
    // Default `acceptFirstMouse: false` would swallow that first click as a
    // focus event — making the anchor toggle (and every other control) feel
    // dead until a second click. true means the first click also registers as
    // an actual click on whatever element it lands on. Safe in all modes.
    acceptFirstMouse: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });

  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  win.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault();
      win.hide();
    }
  });

  // While anchored, listen for user edge-drags so they can widen/narrow the
  // panel; capture the new width, debounce-persist it, and snap-y back to the
  // workArea top + right-edge alignment so the dock can't drift.
  win.on('resize', () => {
    if (!isAnchored || !win || win.isDestroyed()) return;
    const b = win.getBounds();
    const display = screen.getDisplayMatching(b) || screen.getPrimaryDisplay();
    const area = display.workArea;
    // Detect a user edge-drag (width changed materially) vs. a programmatic
    // setBounds we triggered ourselves. Programmatic ones already match the
    // expected x/width, so the snap-back is a no-op for them.
    if (b.width >= ANCHORED_MIN_WIDTH && b.width <= area.width) {
      anchoredWidthOverride = b.width;
    }
    const targetX = area.x + area.width - b.width;
    if (b.x !== targetX || b.y !== area.y || b.height !== area.height) {
      win.setBounds({ x: targetX, y: area.y, width: b.width, height: area.height });
    }
    if (anchorResizeDebounce) clearTimeout(anchorResizeDebounce);
    anchorResizeDebounce = setTimeout(() => {
      persistAnchorState();
      broadcastAnchorState();
      anchorResizeDebounce = null;
    }, 400);
  });

  // If the display the anchored window is on gets unplugged, re-apply against
  // whichever display Electron has moved us to. Without this the panel stays
  // alive but lands at whatever bounds Electron picked, not snapped to the
  // right edge of the new display.
  screen.on('display-removed', () => {
    if (isAnchored) applyAnchorPosition();
  });
}

function broadcastJobEvent(event) {
  BrowserWindow.getAllWindows().forEach(w => {
    w.webContents.send('job-event', event);
  });
}

// ── Export / render tracking ───────────────────────────────────────────────
//
// EditPanel queues the render (lp_base_export), optionally starts it
// (start_render), then this main-process tracker polls render_status every few
// seconds and reports progress to the Jobs panel. Polling (rather than a
// blocking "wait for render" worker command) keeps the single resolve worker —
// shared with every direct renderer call — responsive during a long render.

const EXPORT_POLL_INTERVAL_MS = 2500;
const EXPORT_POLL_MAX_FAILURES = 8; // ~20s of lost contact before giving up

let activeExport = null;
// Sequential multi-batch chain. Holds the export_ids of queued batches waiting
// to render AFTER the current activeExport finishes. The editor selects several
// queued batches in the JobPanel and starts them as one chain; each batch keeps
// the render settings baked into Resolve's queue at queue time, so advancing is
// just StartRendering(nextBatch.jobIds). Drained one at a time on finalizeExport
// (the single point where a batch ends and activeExport is nulled).
let runChain = [];
let exportPollTimer = null;
let exportPollFailures = 0;
let exportSawRendering = false; // becomes true once Resolve reports active rendering
let exportIdlePolls = 0;        // consecutive polls where Resolve isn't rendering
let uploadQueue = [];           // job refs waiting to upload (serial)
let uploadWorkerActive = false; // true while the serial upload worker is draining the queue

// How we decide a render's output file is safe to read before uploading:
// JobStatus === 'Complete' is the primary signal (Resolve finalises the
// container before flipping to Complete); then we confirm the size is stable
// for a few consecutive reads to ride out NAS/OS write-cache lag.
const FILE_STABLE_CHECKS = 3;
const FILE_STABLE_INTERVAL_MS = 1000;
const FILE_STABLE_TIMEOUT_MS = 60_000;

function broadcastExport(channel, payload) {
  BrowserWindow.getAllWindows().forEach(w => w.webContents.send(channel, payload));
}

// ── Other machines (Jobs drawer) ─────────────────────────────────────────
// Live work on THIS machine, sent with every heartbeat so other editpanels
// can show it. Kept short: in-flight exports/uploads, running engine jobs,
// and a running Cut-through step. Finished work is never sent.
const PEER_JOB_NAMES = {
  lp_base_export_round1: 'Queue exports',
  prepare_project:       'Project setup'
};
const { STEP_KEYS: CUT_THROUGH_STEP_KEYS } = require('./workers/cut_through_util');

function exportRunLabel(row, jobs) {
  const first = (jobs && jobs[0]) || {};
  const tl = first.name || first.TimelineName || first.CustomName || first.OutputFilename || '';
  const count = (jobs || []).length;
  const base = tl || row?.projectName || row?.project_name || 'Export';
  return count > 1 ? `${base} +${count - 1}` : base;
}

function collectActiveJobs(engineJobs) {
  const out = [];
  if (activeExport && activeExport.state !== 'queued') {
    out.push({
      kind: activeExport.state === 'uploading' ? 'upload' : 'export',
      label: exportRunLabel(activeExport, activeExport.jobs),
      state: activeExport.state,
      percent: activeExport.state === 'uploading'
        ? (activeExport.uploadPercent ?? 0)
        : (activeExport.percent ?? 0),
      resolve_project: (activeExport.jobs || []).map(j => j?.resolveProjectName).find(Boolean) || resolveProject || null
    });
  }
  if (jobsDb) {
    try {
      const rows = jobsDb.listExportRuns({ state: ['rendering', 'uploading'], limit: 10 });
      for (const r of rows) {
        if (activeExport && r.export_id === activeExport.exportId) continue;
        out.push({
          kind: r.state === 'uploading' ? 'upload' : 'export',
          label: exportRunLabel(r, r.jobs),
          state: r.state,
          percent: r.percent ?? 0,
          resolve_project: (r.jobs || []).map(j => j?.resolveProjectName).find(Boolean) || null
        });
      }
    } catch (_) { /* non-fatal */ }
  }
  for (const j of (engineJobs || []).filter(j => j.state === 'running')) {
    const total = j.steps_total ?? 0;
    out.push({
      kind: 'job',
      label: PEER_JOB_NAMES[j.preset_id] || 'Job',
      state: 'running',
      percent: total > 0 ? Math.round(((j.steps_done ?? 0) / total) * 100) : null,
      resolve_project: resolveProject || null
    });
  }
  if (cutThrough) {
    try {
      const snap = cutThrough.snapshot();
      for (const ct of [snap, snap.bg]) {              // the page's step / Build, and the background run's
        const key = CUT_THROUGH_STEP_KEYS.find(k => ct?.steps?.[k]?.status === 'running');
        if (!key) continue;
        const p = ct.steps[key].progress || {};
        const pct = p.bar ?? p.overall ?? null;
        out.push({
          kind: 'cut_through',
          label: `Cut-through · ${key[0].toUpperCase()}${key.slice(1)}${ct.label ? ` · ${ct.label}` : ''}`,
          state: 'running',
          percent: pct == null ? null : Math.round(pct),
          resolve_project: resolveProject || null
        });
      }
    } catch (_) { /* non-fatal */ }
  }
  return out.slice(0, 20);
}

// Other online machines, as last pulled from LPOS. Broadcast only on change.
let peers = [];
function setPeers(next) {
  const list = Array.isArray(next) ? next : [];
  if (JSON.stringify(list) === JSON.stringify(peers)) return;
  peers = list;
  BrowserWindow.getAllWindows().forEach(w => w.webContents.send('ep-peers', peers));
}

function exportSnapshot() {
  if (!activeExport) return null;
  // chainPending lets the renderer badge the queued batches that will run after
  // this one ("Up next") and distinguish them from unrelated queued batches.
  return { ...activeExport, chainPending: [...runChain], jobs: activeExport.jobs.map(j => ({ ...j })) };
}

// True while a render/upload is in flight or a chain still has batches to run.
// Starting a new chain (or an auto-start export) is blocked while this holds.
function isExportBusy() {
  return Boolean(activeExport) || runChain.length > 0;
}

// Canonical per-job tracking shape, built fresh from either lp_base_export's
// return dicts or a persisted export_runs row (both carry the same key names).
// Transient render/upload fields are reset so a rehydrated queued batch starts
// clean. `started` only sets the initial status label (Ready vs Queued).
function freshTrackedJobs(rawJobs, { started }) {
  return (rawJobs || []).map(j => ({
    job_id: String(j.job_id),
    name: j.name || j.job_id,
    status: started ? 'Ready' : 'Queued',
    percent: 0,
    terminal: false,
    outputPath: null,
    enqueued: false,
    uploadStatus: 'pending',
    uploadPercent: 0,
    assetId: null,
    uploadError: null,
    timelineUid: j.timelineUid || null,
    timelineStartTimecode: j.timelineStartTimecode || null,
    timelineFps: typeof j.timelineFps === 'number' ? j.timelineFps : null,
    resolveProjectName: j.resolveProjectName || null,
  }));
}

function stopExportPoll() {
  if (exportPollTimer) {
    clearInterval(exportPollTimer);
    exportPollTimer = null;
  }
}

function persistActiveExport() {
  if (!jobsDb || !activeExport) return;
  try {
    jobsDb.updateExportRun(activeExport.exportId, {
      state: activeExport.state,
      jobsDone: activeExport.jobsDone,
      percent: activeExport.percent,
      jobs: activeExport.jobs,
      error: activeExport.error || null,
      finishedAt: activeExport.finishedAt || undefined
    });
  } catch (_) { /* non-fatal */ }
}

// --- /editing project rings (docs/editing-dashboard-plan.md) ---
// The timelines + flags take ~5-10 s of Resolve calls, the multicam search ~70 s,
// so the multicams are only re-read once an hour per project (and on the first
// read of a project; the helper keeps them in between).
const PROJECT_STATUS_EVERY_MS = 3 * 60_000;
const PROJECT_STATUS_MULTICAMS_EVERY_MS = 60 * 60_000;
const PROJECT_STATUS_WAIT_MS = 5 * 60_000;
let projectStatusTimer = null;
let projectStatusRunning = false;
const projectStatusMulticamsAt = new Map();   // Resolve project -> when its multicams were last asked for

function withTimeout(promise, ms) {
  let t = null;
  return Promise.race([promise, new Promise((_, reject) => { t = setTimeout(() => reject(new Error('timeout')), ms); })])
    .finally(() => clearTimeout(t));
}

/** Resolve is free: connected, a project open, no render, no cut-through step or queue. */
function resolveFreeForProjectStatus() {
  if (!resolveConnected || !resolveProject) return false;
  if (activeExport) return false;
  if (cutThrough && typeof cutThrough.isBusy === 'function' && cutThrough.isBusy()) return false;
  return true;
}

// refresh: someone pressed Refresh on the project's /editing card (heartbeat
// reply) — read the multicams too and mark the read so LPOS closes the request.
// If it can't run now, the next heartbeat asks again.
async function readProjectStatus({ refresh = false } = {}) {
  if (projectStatusRunning || !lposClient || !lposClient.isConfigured()) return;
  if (!resolveFreeForProjectStatus()) return;
  projectStatusRunning = true;
  try {
    const project = resolveProject;
    const multicams = refresh || Date.now() - (projectStatusMulticamsAt.get(project) || 0) > PROJECT_STATUS_MULTICAMS_EVERY_MS;
    const started = await withTimeout(sendWorkerRequest({ cmd: 'project_status_refresh', multicams }, 'resolve'), 20_000);
    if (refresh && !started?.data?.started) return;
    if (multicams && started?.data?.started) projectStatusMulticamsAt.set(project, Date.now());
    let snap = null;
    const deadline = Date.now() + PROJECT_STATUS_WAIT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 3000));
      snap = (await withTimeout(sendWorkerRequest({ cmd: 'project_status_get' }, 'resolve'), 20_000))?.data || null;
      if (snap && !snap.building) break;
    }
    if (!snap || snap.building || snap.error || snap.project !== project) return;
    const prefs = controlPlane ? controlPlane.getPreferences() : {};
    const lp = ((prefs?.cutThrough || {}).lposProjects || {})[project] || null;
    const instanceId = os.hostname();
    await lposClient.pushProjectStatus({
      instance_id: instanceId,
      display_name: prefs?.displayName || instanceId,
      resolve_project: project,
      lpos_project_id: lp && lp.id ? String(lp.id) : null,
      read_at: snap.read_at ? Math.round(snap.read_at * 1000) : Date.now(),
      timelines: snap.timelines || [],
      multicams: Array.isArray(snap.multicams) ? snap.multicams : null,
      cut_multicams: cutThrough && typeof cutThrough.cutMulticams === 'function' ? cutThrough.cutMulticams(project) : [],
      refresh
    });
  } catch (_err) {
    // silent: the next read tries again (older LPOS without the route answers 404)
  } finally {
    projectStatusRunning = false;
  }
}

// Send waiting /editing events (jobsDb ep_outbox) to LPOS, oldest first, up
// to a few batches per heartbeat. Recorded and refused ids are dropped; on a
// network error or 5xx everything stays for the next beat. A 404 means this
// LPOS has no /api/ep/events yet — keep the events too.
let outboxFlushing = false;
async function flushEditingOutbox(instanceId, displayName) {
  if (!jobsDb || !lposClient || outboxFlushing) return;
  outboxFlushing = true;
  try {
    for (let round = 0; round < 5; round++) {
      const events = jobsDb.takeOutbox(100);
      if (events.length === 0) return;
      const res = await lposClient.pushEvents({ instance_id: instanceId, display_name: displayName, events });
      const gone = [...(res?.done || []), ...(res?.rejected || []).map((r) => (typeof r === 'string' ? r : r?.id))];
      jobsDb.dropOutbox(gone);
      if (events.length < 100 || gone.length === 0) return;
    }
  } finally {
    outboxFlushing = false;
  }
}

function finalizeExport(state, error = null) {
  stopExportPoll();
  uploadQueue = [];  // abandon any not-yet-started uploads
  if (!activeExport) return;

  // On-disk outputs from cleanly-rendered jobs. Computed up front because it
  // both feeds setExportOutputPaths below and decides the terminal state for
  // the upload-off path next.
  const outputs = activeExport.jobs
    .filter(j => j.status === 'Complete' && j.outputPath)
    .map(j => j.outputPath);

  // Upload-off, no-project export → route into the unassigned/push pipeline.
  // The editor rendered through EditPanel with "Upload to LPOS" left off,
  // meaning to push later. A plain 'completed' strands the row: the Exports
  // tab's Unassigned filter and its "Push to LPOS" button both gate on
  // 'complete_unassigned', and the Delivered filter needs an lpos_delivery —
  // so a project-less completed export shows up nowhere actionable (only under
  // "All", mislabeled "Delivered", with no push action). Re-label a clean
  // completion as 'complete_unassigned' (the same state Resolve-discovered
  // orphans use) so exports:push-to-lpos can later assign + upload it. Guarded
  // on having real output files and no project bound — an upload-on export
  // whose auto-upload failed keeps its normal terminal state.
  let effectiveState = state;
  if (
    state === 'completed'
    && !activeExport.projectId
    && !activeExport.uploadEnabled
    && outputs.length > 0
  ) {
    effectiveState = 'complete_unassigned';
  }

  // Upload-ON export whose uploads ALL failed (the renders themselves clean) →
  // route it into the same unassigned/push pipeline instead of parking it at
  // 'partial'. 'partial' is a one-way door: exports:push-to-lpos gates on
  // 'complete_unassigned', so an LPOS outage outlasting the uploader's retry
  // window would otherwise leave a perfectly good render with no route into
  // LPOS short of re-rendering it. Nothing landed, so a later push can't
  // duplicate anything — it is a clean retry of an operation that was a no-op.
  //
  // Deliberately narrow. Every queued render must have succeeded and NO file
  // may have uploaded. A mixed run keeps its 'partial'/'failed' state: pushing
  // again would duplicate the files that did land, and a render failure is a
  // signal the editor needs to see rather than have relabelled as "awaiting
  // project".
  let revertedToUnassigned = false;
  if (
    state === 'partial'
    && activeExport.uploadEnabled
    && outputs.length > 0
    && !activeExport.jobs.some(j => j.status === 'Failed' || j.status === 'Cancelled')
    && !activeExport.jobs.some(j => j.uploadStatus === 'uploaded')
    && activeExport.jobs.some(j => j.uploadStatus === 'failed')
  ) {
    effectiveState = 'complete_unassigned';
    revertedToUnassigned = true;
  }

  activeExport.state = effectiveState;
  activeExport.finishedAt = Date.now();
  if (error) activeExport.error = error;

  // Multi-file upload-off export → split into one complete_unassigned row per
  // file so the editor can push each to a SEPARATE LPOS project. One
  // export_run historically carries the whole batch and pushes to a single
  // project (exports:push-to-lpos uploads every output_path to one chosen
  // project); a combined row therefore can't fan out to different projects.
  // Splitting also keeps the one-click case: the Unassigned view groups rows
  // by Resolve project, so files sharing a project still get a "Push all (N)…"
  // group button — differing destinations use each row's own button. Each
  // child row carries its single output file + its originating job (so the
  // per-job timeline tether survives into push-to-lpos renderMeta).
  //
  // Restricted to the upload-off path. An upload-on export that reverted here
  // (revertedToUnassigned) already had ONE project chosen for the whole batch,
  // so splitting it would turn a single retry click into N project picks for a
  // destination the editor has already told us.
  const completedJobs = activeExport.jobs.filter(j => j.status === 'Complete' && j.outputPath);
  let didSplit = false;
  if (
    jobsDb
    && effectiveState === 'complete_unassigned'
    && !revertedToUnassigned
    && completedJobs.length > 1
  ) {
    const batchId   = activeExport.exportId;
    const startedAt = activeExport.startedAt || Date.now();
    const finishedAt = Date.now();
    completedJobs.forEach((j, i) => {
      const childId = `${batchId}__f${i}`;
      try {
        jobsDb.createExportRun({
          exportId:    childId,
          targetDir:   activeExport.targetDir,
          projectId:   null,
          projectName: null,
          jobs:        [j],
          emit:        false
        });
        jobsDb.updateExportRun(childId, {
          state:      'complete_unassigned',
          jobsDone:   1,
          percent:    100,
          finishedAt
        });
        jobsDb.setExportOutputPaths(childId, [j.outputPath]);
      } catch (_) { /* non-fatal */ }
    });
    // Drop the combined batch row — its files now live as per-file rows. Its
    // JobIds stay accounted for via the child rows' jobs_json, so the
    // reconciler won't re-discover them as fresh orphans.
    try { jobsDb.deleteExportRun(batchId); } catch (_) { /* non-fatal */ }
    didSplit = true;
    void startedAt;
  }

  // Phase 3.5: capture on-disk paths + LPOS delivery info on the row before
  // the in-memory activeExport is dropped. Powers the Exports history page's
  // "Local" and "LPOS" links. Failures here are non-fatal — the existing
  // persistActiveExport below still records the export's state either way.
  // Skipped when we split above: the combined row no longer exists.
  if (jobsDb && activeExport && !didSplit) {
    try {
      if (outputs.length > 0) {
        jobsDb.setExportOutputPaths(activeExport.exportId, outputs);
      }
    } catch (_) { /* non-fatal */ }
    if (revertedToUnassigned) {
      // Clear the LPOS assignment so the row is a genuine unassigned orphan.
      // `complete_unassigned` carries the invariant "no LPOS project bound"
      // — countUnassignedExports, the Unassigned filter and JobPanel's
      // "→ {project}" label all read it that way — and leaving a stale
      // project_name behind would advertise a delivery that never happened.
      try { jobsDb.assignExportProject(activeExport.exportId, null, null); } catch (_) { /* non-fatal */ }
      activeExport.projectId = null;
      activeExport.projectName = null;
    }
    if (activeExport.uploadEnabled) {
      try {
        // Membership is uploadStatus, not assetId: a retried finalize can land
        // the file without returning its id (alreadyFinalized), and such an
        // export is still delivered — it just deep-links to the project rather
        // than to each asset.
        const uploaded = activeExport.jobs.filter(j => j.uploadStatus === 'uploaded');
        if (uploaded.length > 0) {
          jobsDb.setExportLposDelivery(activeExport.exportId, {
            project_id:   activeExport.projectId,
            project_name: activeExport.projectName,
            file_ids:     uploaded.map(j => j.assetId).filter(Boolean),
            uploaded_at:  Date.now()
          });
        }
      } catch (_) { /* non-fatal */ }
    }
  }

  // When we split the batch into per-file rows the combined row was deleted —
  // don't persist it back. The export-complete broadcast still fires so the
  // Exports tab / JobPanel refresh and pick up the new per-file rows.
  if (!didSplit) persistActiveExport();
  broadcastExport('export-complete', exportSnapshot());
  activeExport = null;

  // Sequential chain: start the next selected batch (if any). Skip & continue —
  // this fires for completed AND failed/interrupted batches, so a failure in one
  // batch doesn't stall the rest. An explicit user cancel clears runChain first
  // (see export:cancel), so cancelling the active batch stops the whole chain.
  if (runChain.length > 0) advanceChain();
  // Otherwise pick up the next export left over from before a restart.
  else setTimeout(maybeResumeExports, 0);
}

// One render_status poll at a time (see renderPollInFlight).
function guardedRenderPoll() {
  if (renderPollInFlight) return;
  renderPollInFlight = true;
  pollRenderStatus()
    .catch(() => {})
    .finally(() => { renderPollInFlight = false; });
}

// Start exactly these Resolve render jobs. Resolve's StartRendering returns a
// bool that used to be ignored; a refused start then surfaced ~15s later as a
// vague "Render did not start". Throws with Resolve's verdict instead.
async function startRenderJobs(jobIds) {
  const res = await sendWorkerRequest({ cmd: 'start_render', job_ids: jobIds }, WORKERS.resolve);
  const ok = res?.data?.result !== false;
  console.log(`[export] StartRendering(${jobIds.length} job${jobIds.length !== 1 ? 's' : ''}) -> ${ok}`);
  if (!ok) throw new Error('Resolve refused to start the render. Check the job in Resolve\'s Render Queue.');
  return res;
}

async function pollRenderStatus() {
  if (!activeExport) {
    stopExportPoll();
    return;
  }
  const jobIds = activeExport.jobs.map(j => j.job_id);
  let res;
  try {
    res = await sendWorkerRequest({ cmd: 'render_status', job_ids: jobIds }, WORKERS.resolve);
  } catch (_err) {
    exportPollFailures += 1;
    if (exportPollFailures >= EXPORT_POLL_MAX_FAILURES) {
      finalizeExport('interrupted', 'Lost contact with Resolve while rendering');
    }
    return;
  }
  exportPollFailures = 0;

  const data = res?.data || {};
  const byId = new Map((data.jobs || []).map(s => [String(s.job_id), s]));
  let done = 0;
  let sum = 0;
  for (const j of activeExport.jobs) {
    const s = byId.get(String(j.job_id));
    if (s) {
      j.status = s.status;
      j.percent = Number(s.percent) || 0;
      j.terminal = Boolean(s.terminal);
      // Resolve hands us the exact output path once the job is in the queue.
      if (s.target_dir && s.output_filename) {
        j.outputPath = path.join(s.target_dir, s.output_filename);
      }
    }
    if (j.terminal) done += 1;
    sum += (j.terminal && j.status === 'Complete') ? 100 : (Number(j.percent) || 0);
  }
  activeExport.jobsDone = done;
  activeExport.percent = activeExport.jobs.length ? Math.round(sum / activeExport.jobs.length) : 0;
  if (activeExport.state !== 'uploading') activeExport.state = 'rendering';

  // Overlap: kick off the upload for any timeline that just finished rendering,
  // while the remaining timelines keep rendering.
  maybeEnqueueUploads();

  persistActiveExport();
  broadcastExport('export-progress', exportSnapshot());

  if (data.all_terminal) {
    const anyFailed = activeExport.jobs.some(j => j.status === 'Failed');
    const anyCancelled = activeExport.jobs.some(j => j.status === 'Cancelled');
    onRenderFinished(anyFailed ? 'failed' : anyCancelled ? 'canceled' : 'completed');
    return;
  }

  // Safety net for cases all_terminal can't catch: a job removed from the queue
  // (status never resolves) or a render stopped/never-started outside EditPanel.
  // If Resolve reports it isn't rendering for several consecutive polls, stop.
  if (data.rendering) {
    exportSawRendering = true;
    exportIdlePolls = 0;
  } else {
    exportIdlePolls += 1;
    const threshold = exportSawRendering ? 3 : 6; // ~7.5s after a render, ~15s if it never started
    if (exportIdlePolls >= threshold) {
      const allDone = activeExport.jobsDone === activeExport.jobs.length;
      if (allDone) {
        onRenderFinished('completed');
      } else if (exportSawRendering) {
        onRenderFinished('failed');
      } else {
        const statuses = [...new Set(activeExport.jobs.map(j => j.status || 'unknown'))].join(', ');
        console.log(`[export] render did not start; Resolve job status: ${statuses}`);
        finalizeExport('interrupted', `Render did not start (Resolve status: ${statuses})`);
      }
    }
  }
}

// All renders have reached a terminal state (or the poll gave up). Uploads may
// already be in flight / queued from the overlap path; mark anything that can't
// upload as skipped, reflect the phase, and let the upload worker finalize once
// the queue drains. If uploads aren't enabled, finalize immediately.
function onRenderFinished(renderState) {
  stopExportPoll();
  if (!activeExport) return;
  activeExport.rendersStopped = true;

  // Timelines that didn't render cleanly (or have no output path) won't upload.
  for (const j of activeExport.jobs) {
    if (!j.enqueued && j.uploadStatus === 'pending' && !(j.status === 'Complete' && j.outputPath)) {
      j.uploadStatus = 'skipped';
    }
  }

  if (!activeExport.uploadEnabled) {
    finalizeExport(renderState);
    return;
  }

  if (hasPendingUploads()) {
    activeExport.state = 'uploading';
    persistActiveExport();
    broadcastExport('export-progress', exportSnapshot());
    kickUploadWorker();
  }
  maybeFinalizeExport();
}

function hasPendingUploads() {
  if (!activeExport) return false;
  return uploadWorkerActive
    || uploadQueue.length > 0
    || activeExport.jobs.some(j =>
        j.uploadStatus === 'pending' || j.uploadStatus === 'verifying'
        || j.uploadStatus === 'uploading' || j.uploadStatus === 'retrying');
}

function recomputeUploadPercent() {
  if (!activeExport) return;
  const uploadable = activeExport.jobs.filter(j => j.uploadStatus !== 'skipped');
  const total = uploadable.length || 1;
  const sum = uploadable.reduce((acc, x) => {
    if (x.uploadStatus === 'uploaded') return acc + 100;
    if (x.uploadStatus === 'failed') return acc;
    return acc + (x.uploadPercent || 0);
  }, 0);
  activeExport.uploadPercent = Math.round(sum / total);
}

// Enqueue any just-finished timeline for upload (once). Safe to call every poll.
function maybeEnqueueUploads() {
  if (!activeExport || !activeExport.uploadEnabled) return;
  let added = false;
  for (const j of activeExport.jobs) {
    if (!j.enqueued && j.uploadStatus === 'pending' && j.status === 'Complete' && j.outputPath) {
      j.enqueued = true;
      uploadQueue.push(j);
      added = true;
    }
  }
  if (added) kickUploadWorker();
}

// Serial upload worker — drains the queue one file at a time, concurrently with
// any renders still running. Finalizes the export when it goes idle.
function kickUploadWorker() {
  if (uploadWorkerActive) return;
  uploadWorkerActive = true;
  (async () => {
    try {
      while (activeExport && uploadQueue.length > 0) {
        const job = uploadQueue.shift();
        await uploadOneFile(job);
      }
    } finally {
      uploadWorkerActive = false;
      maybeFinalizeExport();
    }
  })();
}

async function uploadOneFile(job) {
  if (!activeExport) return;

  job.uploadStatus = 'verifying';
  broadcastExport('export-progress', exportSnapshot());

  const ready = await verifyFileReady(job.outputPath);
  if (!activeExport) return;
  if (!ready) {
    job.uploadStatus = 'failed';
    job.uploadError = 'Output file did not stabilise (still being written?)';
    recomputeUploadPercent();
    persistActiveExport();
    broadcastExport('export-progress', exportSnapshot());
    return;
  }

  job.uploadStatus = 'uploading';
  job.uploadPercent = 0;
  broadcastExport('export-progress', exportSnapshot());

  // Phase 5c.1 (2026-06-02): when we captured a Resolve timeline uid + start TC
  // + fps + project name at render dispatch, fold them into a renderMeta payload
  // for the finalize call. LPOS persists this as an editorial_links row tying
  // the asset back to the Resolve timeline so editpanel (any machine) can later
  // pull LPOS comments onto the correct timeline. A partial tether is worse
  // than none — if any required field is missing we omit renderMeta entirely
  // and the asset uploads as untethered.
  let renderMeta = null;
  if (
    job.timelineUid
    && job.timelineStartTimecode
    && typeof job.timelineFps === 'number'
    && job.resolveProjectName
  ) {
    renderMeta = {
      timelineUid: job.timelineUid,
      timelineName: job.name || '',
      timelineStartTimecode: job.timelineStartTimecode,
      timelineFps: job.timelineFps,
      resolveProjectName: job.resolveProjectName,
      renderedAt: new Date().toISOString(),
      renderedFromMachine: os.hostname() || null,
    };
  }

  try {
    const res = await lposClient.pushFileToProject(activeExport.projectId, job.outputPath, {
      fileName: path.basename(job.outputPath),
      isCancelled: () => !activeExport,
      renderMeta,
      // The uploader now rides out transient LPOS outages by resuming the same
      // session (see lpos_client UPLOAD_RETRY_*). Reflect that in the UI as a
      // distinct 'retrying' state — a stalled progress bar with no explanation
      // reads as a hang, and the editor needs to know the export is still alive
      // rather than reaching for a re-render.
      onRetry: ({ phase, attempt, waitMs, error }) => {
        if (!activeExport) return;
        job.uploadStatus = 'retrying';
        job.uploadRetry  = { phase, attempt, waitMs, error, at: Date.now() };
        broadcastExport('export-progress', exportSnapshot());
      },
      onProgress: (p) => {
        if (!activeExport) return;
        // Any forward progress means the connection recovered — drop back out
        // of 'retrying' so the badge stops flashing after a one-off blip.
        job.uploadStatus = 'uploading';
        job.uploadRetry = null;
        job.uploadPercent = p.pct;
        recomputeUploadPercent();
        broadcastExport('export-progress', exportSnapshot());
      }
    });
    job.uploadStatus = 'uploaded';
    job.uploadPercent = 100;
    job.uploadRetry = null;
    // A null assetId here is NOT a failure: lpos_client returns
    // { asset: null, alreadyFinalized: true } when a retried finalize finds the
    // session already complete. The file is in LPOS either way.
    job.assetId = res?.asset?.assetId || null;
  } catch (err) {
    job.uploadStatus = 'failed';
    job.uploadError = err?.data?.error || err?.message || String(err);
  }

  if (!activeExport) return;
  recomputeUploadPercent();
  persistActiveExport();
  broadcastExport('export-progress', exportSnapshot());
}

// Confirm a render output is safe to read: it must exist, be non-empty, and have
// a size that holds steady across a few consecutive reads (rides out write-cache
// / NAS flush lag after Resolve reports the job Complete). Times out → not ready.
async function verifyFileReady(filePath) {
  if (!filePath) return false;
  const start = Date.now();
  let lastSize = -1;
  let stable = 0;
  while (Date.now() - start < FILE_STABLE_TIMEOUT_MS) {
    if (!activeExport) return false;
    let size = -1;
    try { size = (await fs.promises.stat(filePath)).size; } catch { size = -1; }
    if (size > 0 && size === lastSize) {
      stable += 1;
      if (stable >= FILE_STABLE_CHECKS) return true;
    } else {
      stable = 0;
    }
    lastSize = size;
    await new Promise(r => setTimeout(r, FILE_STABLE_INTERVAL_MS));
  }
  return false;
}

// Finalize once renders are done AND no upload work remains. The single authority
// for ending an export (called by the poll, onRenderFinished, and the worker).
function maybeFinalizeExport() {
  if (!activeExport) return;
  if (!activeExport.rendersStopped) return;
  if (hasPendingUploads()) return;

  const completed   = activeExport.jobs.filter(j => j.status === 'Complete');
  const anyRendFail = activeExport.jobs.some(j => j.status === 'Failed');
  const anyCancel   = activeExport.jobs.some(j => j.status === 'Cancelled');
  const anyUpFail   = activeExport.uploadEnabled && activeExport.jobs.some(j => j.uploadStatus === 'failed');

  let outcome;
  if (completed.length === 0) {
    outcome = (anyCancel && !anyRendFail) ? 'canceled' : 'failed';
  } else if (anyRendFail || anyCancel || anyUpFail) {
    outcome = 'partial';
  } else {
    outcome = 'completed';
  }
  finalizeExport(outcome);
}

function startExportTracking({ exportId, jobs, targetDir, projectId, projectName, started }) {
  stopExportPoll();
  activeExport = {
    exportId,
    // Per-job tracking. uploadStatus: pending | verifying | uploading | retrying
    // | uploaded | failed | skipped. Tether fields (timelineUid/…) are null on older Resolve
    // builds without GetUniqueId; the upload worker then omits renderMeta and no
    // editorial_links row is written LPOS-side — the asset still uploads cleanly.
    jobs: freshTrackedJobs(jobs, { started }),
    targetDir: targetDir || null,
    projectId: projectId || null,
    projectName: projectName || null,
    started: Boolean(started),
    startedAt: Date.now(),
    finishedAt: null,
    state: started ? 'rendering' : 'queued',  // queued | rendering | uploading | <terminal>
    percent: 0,
    uploadPercent: 0,
    jobsDone: 0,
    uploadEnabled: false,       // set when rendering begins (project chosen + LPOS reachable)
    rendersStopped: false,      // every render job has reached a terminal state
    error: null
  };
  uploadQueue = [];
  uploadWorkerActive = false;
  if (jobsDb) {
    try {
      jobsDb.createExportRun({
        exportId, targetDir, projectId, projectName, jobs: activeExport.jobs,
        state: started ? 'rendering' : 'queued'
      });
    } catch (_) { /* non-fatal */ }
  }
  persistActiveExport();  // sync the real state (queued vs rendering) into the row
  broadcastExport('export-progress', exportSnapshot());

  if (started) beginExportPolling();
}

// Persist a batch as a queued export_runs row WITHOUT making it the active
// export. This is the multi-batch foundation: queueing a second (third, …)
// batch no longer clobbers the in-memory activeExport — each batch's render
// jobs are already configured in Resolve's queue (lp_base_export ran at queue
// time), so the row only needs to remember which JobIds + upload target belong
// to it. Started later via a chain.
function persistQueuedBatch({ exportId, jobs, targetDir, projectId, projectName }) {
  const built = freshTrackedJobs(jobs, { started: false });
  if (jobsDb) {
    try {
      jobsDb.createExportRun({
        exportId,
        targetDir: targetDir || null,
        projectId: projectId || null,
        projectName: projectName || null,
        jobs: built,
        state: 'queued'
      });
    } catch (_) { /* non-fatal */ }
  }
  // Nudge the JobPanel / Exports list to reload so the queued batch appears.
  broadcastExport('export-queued', { exportId });
}

// Rehydrate a queued export_runs row into activeExport and start rendering it.
// Used by the chain runner. Resolve still holds the batch's render jobs with
// their original settings, so this is just StartRendering(its JobIds) + poll.
async function activateQueuedRow(row) {
  markJobsOwned(row.jobs);
  stopExportPoll();
  const jobs = freshTrackedJobs(row.jobs || [], { started: true });
  activeExport = {
    exportId: row.export_id,
    jobs,
    targetDir: row.target_dir || null,
    projectId: row.project_id || null,
    projectName: row.project_name || null,
    started: true,
    startedAt: Date.now(),
    finishedAt: null,
    state: 'rendering',
    percent: 0,
    uploadPercent: 0,
    jobsDone: 0,
    uploadEnabled: false,
    rendersStopped: false,
    error: null
  };
  uploadQueue = [];
  uploadWorkerActive = false;
  persistActiveExport();
  broadcastExport('export-progress', exportSnapshot());

  try {
    await startRenderJobs(jobs.map(j => j.job_id));
  } catch (err) {
    // Skip & continue: a batch that won't start is marked failed and the chain
    // moves on to the next one rather than stalling the whole run.
    const msg = err?.error?.message || err?.error || err?.message || String(err);
    finalizeExport('failed', `Could not start render: ${msg}`);
    return;
  }
  beginExportPolling();
}

// Pop the next queued batch off the chain and start it. Skips rows that have
// gone missing or are no longer queued (e.g. cleared from the Exports page
// between selection and reaching them). Called only when activeExport is null.
function advanceChain() {
  while (runChain.length > 0) {
    const nextId = runChain.shift();
    const row = jobsDb ? jobsDb.getExportRun(nextId) : null;
    if (!row || row.state !== 'queued') continue;
    activateQueuedRow(row).catch(() => {});
    return;
  }
  // Chain drained — nothing left to start.
  broadcastExport('export-queued', { exportId: null, chainDrained: true });
}

// ── Resume exports across an EditPanel restart ─────────────────────────────
// Resolve keeps rendering when EditPanel closes, and the export_runs row keeps
// everything needed to carry on: the JobIds, the LPOS project, and each file's
// output path + upload state. On startup those rows are parked as
// 'interrupted' (see JobsDb.clearStaleExportRuns) and listed here; once Resolve
// is connected with the export's project open, the row becomes activeExport
// again and the normal poll → upload → finalize path takes over. Files already
// uploaded are not re-uploaded; a file that was mid-upload starts over.
let pendingResumeIds = [];

function maybeResumeExports() {
  if (!jobsDb || !resolveConnected || activeExport || pendingResumeIds.length === 0) return;
  for (const id of [...pendingResumeIds]) {
    let row = null;
    try { row = jobsDb.getExportRun(id); } catch (_) { row = null; }
    if (!row || row.state !== 'interrupted') {
      pendingResumeIds = pendingResumeIds.filter(x => x !== id);
      continue;
    }
    // Resolve's render queue is per project: only resume against the project
    // the batch was queued in. Otherwise wait (re-checked on every CONNECTED).
    const wantProject = (row.jobs || []).map(j => j?.resolveProjectName).find(Boolean) || null;
    if (wantProject && resolveProject && wantProject !== resolveProject) {
      try { jobsDb.updateExportRun(id, { error: `Open "${wantProject}" in Resolve to resume.` }); } catch (_) {}
      broadcastExport('export-reconciled', { exportId: id });
      continue;
    }
    pendingResumeIds = pendingResumeIds.filter(x => x !== id);
    resumeExportRow(row);
    return; // one active export at a time; the rest resume after it finishes
  }
}

function resumeExportRow(row) {
  stopExportPoll();
  markJobsOwned(row.jobs);
  const jobs = (row.jobs || []).map((j) => {
    const base = freshTrackedJobs([j], { started: true })[0];
    // Keep what was already known; reset only in-flight upload phases.
    const keepUpload = ['uploaded', 'skipped', 'failed'].includes(j.uploadStatus);
    return {
      ...base,
      status: j.status || base.status,
      percent: Number(j.percent) || 0,
      terminal: Boolean(j.terminal),
      outputPath: j.outputPath || null,
      uploadStatus: keepUpload ? j.uploadStatus : 'pending',
      uploadPercent: j.uploadStatus === 'uploaded' ? 100 : 0,
      assetId: j.assetId || null,
      uploadError: j.uploadStatus === 'failed' ? (j.uploadError || null) : null,
    };
  });
  activeExport = {
    exportId: row.export_id,
    jobs,
    targetDir: row.target_dir || null,
    projectId: row.project_id || null,
    projectName: row.project_name || null,
    started: true,
    startedAt: row.started_at || Date.now(),
    finishedAt: null,
    state: 'rendering',
    percent: Number(row.percent) || 0,
    uploadPercent: 0,
    jobsDone: Number(row.jobs_done) || 0,
    uploadEnabled: false,
    rendersStopped: false,
    error: null
  };
  uploadQueue = [];
  uploadWorkerActive = false;
  try { jobsDb.updateExportRun(row.export_id, { finishedAt: null }); } catch (_) {}
  persistActiveExport();
  const line = `[export] Resumed ${jobs.length}-timeline export after restart${row.project_name ? ` (uploading to ${row.project_name})` : ''}.`;
  console.log(line);
  BrowserWindow.getAllWindows().forEach(w => w.webContents.send('helper-message', line));
  broadcastExport('export-progress', exportSnapshot());
  beginExportPolling();
}

// Start (or restart) the render-status poll loop for the active export.
function beginExportPolling() {
  stopExportPoll();
  exportPollFailures = 0;
  exportSawRendering = false;
  exportIdlePolls = 0;
  // Decide once, as rendering begins, whether finished files should auto-upload.
  if (activeExport) {
    activeExport.uploadEnabled = Boolean(
      activeExport.projectId && lposClient && lposClient.isConfigured()
    );
  }
  exportPollTimer = setInterval(guardedRenderPoll, EXPORT_POLL_INTERVAL_MS);
  // First poll shortly after StartRendering so the bar moves off zero quickly.
  setTimeout(guardedRenderPoll, 800);
}

// ── Phase 3.5 — orphan export reconciliation ─────────────────────────────────
//
// Independent of the activeExport tracker above. The tracker only polls
// render_status for jobs the editor queued through EditPanel's overlay; an
// editor who hit Render directly in Resolve would never appear on its radar.
// This loop polls list_render_jobs every few seconds whenever Resolve is
// connected, diffs every JobId against `export_runs.jobs_json`, and inserts
// any unknowns as source='reconciled' orphans (project_id=NULL, awaiting the
// editor's explicit project pick from the Exports page).
//
// Belt-and-suspenders re-attach: EditPanel-queued exports (Batch 4) prefix
// CustomName with "[lpos:<export_id>] …". If we see that prefix on an
// otherwise-untracked job — meaning its export_runs row was lost (SQLite
// write failure mid-render, etc.) — we re-attach instead of creating a
// duplicate orphan.

const RECONCILE_INTERVAL_MS = 3000;
// Worker commands at or above this duration are logged to the Console.
const SLOW_WORKER_CMD_MS = 3000;
// Overlap guards for the two polling loops. The Resolve worker answers one
// command at a time; without these, a tick slower than its interval queued
// another request behind it every interval, so the backlog grew without bound
// and user actions (pre-export check, queueing) waited minutes behind it.
let reconcileInFlight = false;
let renderPollInFlight = false;
const RECONCILE_DISMISS_THRESHOLD = 3;  // consecutive ticks of absence ≈ 9s
let reconcileTimer = null;
// Map<exportId, missCount> — counts consecutive ticks an orphan's JobId was
// missing from Resolve's queue. Resets on every sighting. Cleared on terminal
// transitions and on stop. Keeps the rare race (queue rebuilding mid-tick)
// from flipping a rendering orphan to dismissed_in_resolve prematurely.
const reconcileMissCounters = new Map();
// Map<exportId, missCount> for the Phase 3.5.3 user_dismissed prune pass.
// When the user hard-deletes a row from the Exports page, the row is
// tombstoned (state='user_dismissed') so its JobId stays in trackedJobIds
// and the reconciler doesn't re-discover it as an orphan. Once Resolve's
// queue no longer holds that JobId, the row is safe to actually delete —
// debounced over RECONCILE_DISMISS_THRESHOLD ticks to ride out queue
// rebuild blips, same as the existing dismissed_in_resolve debounce.
const userDismissedPruneCounters = new Map();

// Phase 3.5.6 (2026-06-26) — orphan-discovery suppression during EditPanel's
// own queue dispatch. Counts export:start handlers currently in flight (a
// counter, not a boolean, so overlapping dispatches nest safely). While > 0
// the reconciler must NOT create orphan rows: lp_base_export adds each render
// job to Resolve's queue one-by-one (~1s settle per timeline), so for a
// multi-clip batch the JobIds are live in GetRenderJobList for several seconds
// BEFORE export:start writes the batch's export_runs row. A reconcile tick
// landing in that window would mis-classify those still-being-queued jobs as
// direct-in-Resolve orphans — producing a duplicate per-clip row for every
// timeline alongside the single batch row. A fixed tick-debounce can't fix
// this (a large enough batch outlasts any fixed threshold); gating on the
// actual dispatch duration is exact regardless of clip count.
let exportQueueInFlight = 0;

function startReconcileLoop() {
  stopReconcileLoop();
  if (!jobsDb) return;
  reconcileTimer = setInterval(() => {
    // Skip while the previous tick is still running, and while EditPanel is
    // itself queueing an export (that dispatch needs the worker, and the
    // orphan pass is suppressed during it anyway).
    if (reconcileInFlight || exportQueueInFlight > 0) return;
    reconcileInFlight = true;
    reconcileTick()
      .catch(err => {
        // Silent on the tick path — tick errors are rate-limited noise. If the
        // worker is down we'll see it in the worker logs already.
        void err;
      })
      .finally(() => { reconcileInFlight = false; });
  }, RECONCILE_INTERVAL_MS);
}

function stopReconcileLoop() {
  if (reconcileTimer) {
    clearInterval(reconcileTimer);
    reconcileTimer = null;
  }
  reconcileMissCounters.clear();
}

// Extract the "[lpos:<exportId>]" tag from a Resolve CustomName, if present.
// Format authored in Batch 4 by SetRenderSettings(CustomName). Used by the
// reconciler to re-attach orphan-looking jobs whose export_runs row was lost.
function extractEditpanelExportId(customName) {
  if (!customName || typeof customName !== 'string') return null;
  const m = customName.match(/^\[lpos:([A-Za-z0-9_-]+)\]/);
  return m ? m[1] : null;
}

// Every JobId currently held by a non-dismissed export_runs row. Drives the
// "is this job an orphan?" check. We deliberately keep `delivered` / `failed`
// in here too: Resolve continues to list completed jobs in the queue until
// the editor manually clears them, and we don't want to re-discover them as
// new orphans every tick.
// JobIds EditPanel queued itself this session, recorded the moment
// lp_base_export returns them — independent of the export_runs table. The
// reconciler never adopts one of these as an orphan, even if a DB read fails or
// a row write was lost (2026-10-02: a 36-timeline batch got a duplicate orphan
// row per render while it was still exporting).
const ownedJobIds = new Set();
function markJobsOwned(jobs) {
  for (const j of jobs || []) {
    const id = j?.job_id ?? j?.JobId;
    if (id != null) ownedJobIds.add(String(id));
  }
}

// Returns null (not an empty set) when the table can't be read, so the caller
// skips the tick instead of treating every Resolve job as an orphan.
function collectTrackedJobIds() {
  const ids = new Set();
  if (!jobsDb) return null;
  let rows;
  try {
    rows = jobsDb.listExportRuns({ limit: 5000 });
  } catch (err) {
    console.warn('[reconcile] could not read export history; skipping tick:', err?.message || err);
    return null;
  }
  for (const r of rows) {
    if (r.state === 'dismissed_in_resolve') continue;
    const jobs = Array.isArray(r.jobs) ? r.jobs : [];
    for (const j of jobs) {
      const id = j?.JobId ?? j?.job_id;
      if (id != null) ids.add(String(id));
    }
  }
  return ids;
}

// Delete reconciled orphan rows whose JobId is also held by an EditPanel-queued
// row (source != 'reconciled'). Safe: the EditPanel row stays authoritative for
// that render, and its JobId stays tracked, so nothing is re-discovered.
function removeDuplicateOrphans() {
  if (!jobsDb) return;
  let rows;
  try { rows = jobsDb.listExportRuns({ limit: 5000 }); } catch (_) { return; }
  const owned = new Set(ownedJobIds);
  for (const r of rows) {
    if (r.source === 'reconciled') continue;
    for (const j of (Array.isArray(r.jobs) ? r.jobs : [])) {
      const id = j?.job_id ?? j?.JobId;
      if (id != null) owned.add(String(id));
    }
  }
  let removed = 0;
  for (const r of rows) {
    if (r.source !== 'reconciled' || !String(r.export_id).startsWith('orphan_')) continue;
    const jid = String(r.export_id).slice('orphan_'.length);
    if (!owned.has(jid)) continue;
    try { jobsDb.deleteExportRun(r.export_id); removed += 1; } catch (_) { /* non-fatal */ }
  }
  if (removed > 0) {
    console.warn(`[reconcile] Removed ${removed} duplicate render row${removed !== 1 ? 's' : ''} already tracked by an EditPanel export.`);
    BrowserWindow.getAllWindows().forEach(w => w.webContents.send('helper-message', `[reconcile] Removed ${removed} duplicate render row${removed !== 1 ? 's' : ''}.`));
    broadcastExport('export-reconciled', { cleared: true, removedDuplicates: removed });
  }
}

// Update an orphan row's progress + state from the latest list_render_jobs
// reading. No-op for editpanel-queued (source='editpanel') rows — the
// activeExport tracker already drives their state authoritatively.
function maybeUpdateOrphanProgress(jobId, liveJob) {
  const orphanId = `orphan_${jobId}`;
  let row;
  try { row = jobsDb.getExportRun(orphanId); } catch (_) { return; }
  if (!row || row.source !== 'reconciled') return;

  // Phase 3.5.5 (2026-06-08) — generalization of 3.5.4's user_dismissed-only
  // revive. The same bug class affects EVERY terminal state where the row
  // remains in trackedJobIds: when Resolve says the JobId is actively
  // rendering again (non-terminal status = Rendering / Ready), the editor
  // re-ran the queue item via "Render Again" and our row should transition
  // back to 'rendering' so the existing progress/completion logic below takes
  // over. Without this, the row stays stuck in its prior terminal state
  // (failed / canceled / interrupted / complete_unassigned / user_dismissed)
  // and the re-render is silently swallowed.
  //
  // Resolve keeps a JobId STABLE across re-runs of the same render-queue
  // item — that's the whole reason this bug class exists. Our row's primary
  // key (orphan_<jobId>) still matches the same Resolve job after a Render
  // Again, so the reconciler routes the JobId here instead of creating a
  // fresh orphan via the INSERT OR IGNORE path (which would silently drop
  // anyway due to export_id collision).
  //
  // Status=Complete (terminal) does NOT trigger revive — Resolve keeps
  // completed jobs in the queue indefinitely, and a "still complete" tick
  // is the no-op case 3.5.3's tombstone is supposed to absorb.
  //
  // States deliberately NOT revived:
  //   - `delivered` / `partial` — have LPOS-side state. Silently invalidating
  //     would orphan the LPOS upload. Editor must manually delete + re-render
  //     if they really mean to overwrite a delivered asset.
  //   - `dismissed_in_resolve` — special-cased by `collectTrackedJobIds`
  //     (excluded from trackedJobIds), so a reappearing JobId routes to the
  //     orphan-creation branch instead of here. Separate latent bug: that
  //     branch does INSERT OR IGNORE so the row never gets revived. Flagged
  //     as follow-up; not addressed here.
  //
  // Edge case: a re-render that completes between consecutive 3s reconcile
  // ticks would never be observed as Rendering — the revive wouldn't fire,
  // and the editor would need to Render Again again. Acceptable vs. the
  // false-positive risk of revive-on-any-terminal-status heuristics.
  const REVIVABLE_TERMINAL_STATES = new Set([
    'complete_unassigned', 'failed', 'canceled', 'interrupted', 'user_dismissed'
  ]);
  if (REVIVABLE_TERMINAL_STATES.has(row.state) && !liveJob.terminal) {
    const previousState = row.state;
    try {
      // Clear error + finishedAt so the row looks like a fresh render. The
      // stale 'Resolve render <status>' message from a prior 'failed' run
      // shouldn't hang around once the row is actively rendering again.
      jobsDb.setExportState(orphanId, 'rendering', {
        error: null,
        finishedAt: null
      });
      jobsDb.setExportHiddenFromJobpanel(orphanId, false);
      // Clear both prune-debounce counters — a revived row shouldn't carry
      // stale miss counts from when it was tombstoned (Phase 3) or rendering-
      // dismissed (Phase 2).
      userDismissedPruneCounters.delete(orphanId);
      reconcileMissCounters.delete(orphanId);
      broadcastExport('export-reconciled', {
        exportId: orphanId, jobId, state: 'rendering',
        revived: true, previousState
      });
    } catch (_) { return; }
    // Re-read so the row reflects the new 'rendering' state for the gate
    // below + the progress-update logic that follows.
    try { row = jobsDb.getExportRun(orphanId); } catch (_) { return; }
    if (!row) return;
  }

  if (row.state !== 'rendering') return;

  const updates = {};
  const livePercent = Number(liveJob.percent) || 0;
  if (livePercent !== row.percent) updates.percent = livePercent;

  if (liveJob.terminal && liveJob.status === 'Complete') {
    updates.state = 'complete_unassigned';
    updates.jobsDone = 1;
    updates.percent = 100;
    updates.finishedAt = Date.now();
    if (liveJob.target_dir && liveJob.output_filename) {
      try {
        jobsDb.setExportOutputPaths(orphanId, [path.join(liveJob.target_dir, liveJob.output_filename)]);
      } catch (_) { /* non-fatal */ }
    }
  } else if (liveJob.terminal && (liveJob.status === 'Failed' || liveJob.status === 'Cancelled')) {
    updates.state = 'failed';
    updates.error = `Resolve render ${String(liveJob.status).toLowerCase()}`;
    updates.finishedAt = Date.now();
  }

  if (Object.keys(updates).length > 0) {
    try {
      jobsDb.updateExportRun(orphanId, updates);
      broadcastExport('export-reconciled', { exportId: orphanId, jobId, ...updates });
    } catch (_) { /* non-fatal */ }
  }
}

async function reconcileTick() {
  if (!jobsDb) return;
  if (!resolveConnected) return;

  let res;
  try {
    res = await sendWorkerRequest({ cmd: 'list_render_jobs' }, WORKERS.resolve);
  } catch (_err) {
    // Worker not ready / Resolve hiccup — try again next tick.
    return;
  }

  const data = res?.data || {};
  const liveJobs = Array.isArray(data.jobs) ? data.jobs : [];
  const resolveProjectName = data.project_name || resolveProject || null;
  const liveJobIds = new Set(liveJobs.map(j => String(j.job_id || '')).filter(Boolean));

  const trackedJobIds = collectTrackedJobIds();
  if (!trackedJobIds) return;
  if (activeExport) markJobsOwned(activeExport.jobs);
  for (const id of ownedJobIds) trackedJobIds.add(id);

  // Self-heal: drop any reconciled orphan row that duplicates a render
  // EditPanel itself queued (e.g. rows created by the duplicate bug above).
  removeDuplicateOrphans();

  // Phase 5c.11 (2026-06-08): lazy-fetched per-tick map of
  // timelineName → { uid, startTimecode, fps } for the *currently open* Resolve
  // project, used to tether new orphans. Only populated if we actually find an
  // orphan to insert (the common case is zero orphans per tick → no extra
  // worker call). Names that appear on more than one timeline are dropped from
  // the lookup — we can't pick a UID we're not sure of, and a partial tether
  // is worse than none (LPOS finalize rejects malformed renderMeta with 400;
  // and the wrong UID would silently mis-tether comments to the wrong
  // timeline). Degraded path: orphan gets created without timeline metadata
  // and uploads untethered, matching today's behavior.
  let timelineLookupPromise = null;
  const getTimelineLookup = () => {
    if (timelineLookupPromise) return timelineLookupPromise;
    timelineLookupPromise = (async () => {
      try {
        const r = await sendWorkerRequest({ cmd: 'list_timelines' }, WORKERS.resolve);
        const rows = r?.data?.timelines || [];
        const byName = new Map();
        const ambiguous = new Set();
        for (const row of rows) {
          if (!row || !row.name || !row.uid) continue;
          if (byName.has(row.name)) {
            ambiguous.add(row.name);
          } else {
            byName.set(row.name, {
              uid: row.uid,
              startTimecode: row.start_timecode || null,
              fps: typeof row.fps === 'number' ? row.fps : null,
            });
          }
        }
        for (const n of ambiguous) byName.delete(n);
        return byName;
      } catch (_) {
        return new Map();
      }
    })();
    return timelineLookupPromise;
  };

  // 1. Sweep every live Resolve job. Three outcomes per job:
  //    a) tracked → maybe-update orphan progress (no-op for editpanel-queued)
  //    b) has [lpos:…] tag for a known export → re-attach
  //    c) truly unknown → create orphan row
  for (const j of liveJobs) {
    const jid = String(j.job_id || '');
    if (!jid) continue;

    if (trackedJobIds.has(jid)) {
      maybeUpdateOrphanProgress(jid, j);
      reconcileMissCounters.delete(`orphan_${jid}`);
      continue;
    }

    const taggedExportId = extractEditpanelExportId(j.custom_name);
    if (taggedExportId) {
      let taggedRow;
      try { taggedRow = jobsDb.getExportRun(taggedExportId); } catch (_) { taggedRow = null; }
      if (taggedRow) {
        // Lost-row recovery: rebind this JobId onto the known editpanel export
        // rather than creating an orphan. The activeExport tracker may pick it
        // up next tick if the export is still active, but at minimum the row's
        // jobs_json now records the JobId so subsequent ticks won't keep
        // re-discovering it.
        const existingJobs = Array.isArray(taggedRow.jobs) ? taggedRow.jobs : [];
        const already = existingJobs.some(x => String(x?.JobId ?? x?.job_id) === jid);
        if (!already) {
          existingJobs.push({
            JobId: jid,
            TimelineName: j.timeline_name,
            CustomName: j.custom_name,
            RenderJobName: j.render_job_name,
            TargetDir: j.target_dir,
            OutputFilename: j.output_filename
          });
          try {
            jobsDb.updateExportRun(taggedExportId, { jobs: existingJobs });
          } catch (_) { /* non-fatal */ }
        }
        continue;
      }
      // Tagged but the export_id doesn't exist anymore (deleted, fresh
      // install, etc.) — fall through and treat as a fresh orphan.
    }

    // c) True orphan — insert.
    // Suppress while EditPanel is mid-queue: these may be jobs lp_base_export
    // is still adding to Resolve's queue before export:start records the batch
    // row. Skipping is safe — once dispatch finishes the batch row exists and
    // the JobIds are tracked (branch a), so they never reach here; a genuine
    // direct-in-Resolve render is simply discovered on the next tick after the
    // queue operation completes. See exportQueueInFlight declaration.
    if (exportQueueInFlight > 0) continue;
    // Last-moment re-check against a fresh read + the in-memory owned set, in
    // case a batch row landed after this tick's snapshot was taken.
    if (ownedJobIds.has(jid)) continue;
    const freshTracked = collectTrackedJobIds();
    if (!freshTracked || freshTracked.has(jid)) continue;
    console.warn(`[reconcile] Adopting render not queued by EditPanel: '${j.timeline_name || j.render_job_name || jid}' (JobId ${jid}, status ${j.status || '?'}, ${freshTracked.size} tracked ids, ${ownedJobIds.size} owned this session)`);

    const isComplete = j.terminal && j.status === 'Complete';
    const isFailed   = j.terminal && (j.status === 'Failed' || j.status === 'Cancelled');
    const initialState = isComplete ? 'complete_unassigned' : (isFailed ? 'failed' : 'rendering');
    const orphanId = `orphan_${jid}`;

    // Phase 5c.11 (2026-06-08): capture timeline tether at discovery time. The
    // render job record only carries the timeline NAME — we resolve it to
    // {uid, startTimecode, fps} via list_timelines so the eventual
    // push-to-LPOS can send a full renderMeta block and write an
    // editorial_links row. Done here (not at push time) because the user may
    // close the Resolve project before assigning — capturing at discovery
    // freezes the tether in jobs_json where it survives indefinitely.
    let tether = null;
    if (j.timeline_name) {
      const lookup = await getTimelineLookup();
      const hit = lookup.get(j.timeline_name);
      if (hit && hit.uid && hit.startTimecode && typeof hit.fps === 'number') {
        tether = hit;
      }
    }

    let result;
    try {
      result = jobsDb.createOrphanExportRun({
        exportId: orphanId,
        targetDir: j.target_dir,
        // project_name on the export_runs row is the LPOS project name; for an
        // orphan we don't have an LPOS assignment yet (the editor picks one
        // from the Exports page). Leave NULL. The source Resolve project name
        // lives per-job below — same field name startExportTracking uses
        // (resolveProjectName) so downstream UI code can treat both shapes the
        // same way.
        projectName: null,
        jobs: [{
          JobId: jid,
          TimelineName: j.timeline_name,
          CustomName: j.custom_name,
          RenderJobName: j.render_job_name,
          TargetDir: j.target_dir,
          OutputFilename: j.output_filename,
          status: j.status,
          percent: Number(j.percent) || 0,
          resolveProjectName: resolveProjectName,
          // Tether fields (Phase 5c.11). Null when timeline isn't loaded in
          // Resolve right now or its name is ambiguous within the project.
          // Push-to-LPOS reads these to build renderMeta; all-or-nothing —
          // if any one is null it skips renderMeta entirely.
          timelineUid:           tether ? tether.uid : null,
          timelineStartTimecode: tether ? tether.startTimecode : null,
          timelineFps:           tether ? tether.fps : null
        }],
        state: initialState
      });
    } catch (_err) {
      continue;
    }

    if (result?.inserted) {
      // Backfill terminal-row fields the createOrphan call doesn't take
      // explicitly (it's tuned for the rendering-discovery case).
      const post = {};
      if (isComplete || isFailed) {
        post.percent = isComplete ? 100 : (Number(j.percent) || 0);
        post.jobsDone = 1;
        post.finishedAt = Date.now();
        if (isFailed) post.error = `Resolve render ${String(j.status).toLowerCase()}`;
      }
      if (Object.keys(post).length > 0) {
        try { jobsDb.updateExportRun(orphanId, post); } catch (_) { /* non-fatal */ }
      }
      if (isComplete && j.target_dir && j.output_filename) {
        try {
          jobsDb.setExportOutputPaths(orphanId, [path.join(j.target_dir, j.output_filename)]);
        } catch (_) { /* non-fatal */ }
      }
      broadcastExport('export-reconciled', {
        exportId: orphanId,
        jobId: jid,
        state: initialState,
        discovered: true
      });
    }

    reconcileMissCounters.delete(orphanId);
  }

  // 2. Detect orphans whose JobId vanished from Resolve's queue. Only counts
  //    against still-rendering orphans (terminal ones shouldn't transition to
  //    dismissed). Debounced over RECONCILE_DISMISS_THRESHOLD consecutive ticks
  //    so a transient queue-rebuild blip doesn't trip the deletion.
  //
  //    The editor removed this render from Resolve before it finished, so they
  //    don't want EditPanel tracking it anymore — we hard-DELETE the row rather
  //    than keeping a `dismissed_in_resolve` tombstone. This is safe precisely
  //    because the JobId is already absent from Resolve's queue (that absence
  //    is the trigger): there's nothing left to re-discover, so the tombstone
  //    that protected against re-discovery elsewhere serves no purpose here. If
  //    Resolve genuinely re-queues the same JobId after the debounce window
  //    (queue rebuild), re-discovering it as a fresh orphan is the correct,
  //    desired behavior.
  let openOrphans;
  try {
    openOrphans = jobsDb.listExportRuns({ source: 'reconciled', state: 'rendering', limit: 500 });
  } catch (_) {
    openOrphans = [];
  }
  for (const orphan of openOrphans) {
    const firstJob = Array.isArray(orphan.jobs) ? orphan.jobs[0] : null;
    const jid = firstJob ? String(firstJob.JobId ?? firstJob.job_id ?? '') : '';
    const fallbackJid = (!jid && typeof orphan.export_id === 'string')
      ? orphan.export_id.replace(/^orphan_/, '')
      : jid;
    const checkJid = jid || fallbackJid;
    if (!checkJid) continue;

    if (liveJobIds.has(checkJid)) {
      reconcileMissCounters.delete(orphan.export_id);
      continue;
    }

    const misses = (reconcileMissCounters.get(orphan.export_id) || 0) + 1;
    reconcileMissCounters.set(orphan.export_id, misses);
    if (misses >= RECONCILE_DISMISS_THRESHOLD) {
      try {
        jobsDb.deleteExportRun(orphan.export_id);
      } catch (_) { /* non-fatal */ }
      reconcileMissCounters.delete(orphan.export_id);
      broadcastExport('export-reconciled', {
        exportId: orphan.export_id,
        state: 'deleted',
        dismissed: true
      });
    }
  }

  // Note: there is intentionally NO "GC stale dismissed rows" pass here.
  // hidden_from_jobpanel is a UI-visibility flag, not a soft-delete — rows
  // dismissed from JobPanel are permanent records in ExportsPanel. The
  // reconciler skips re-creation because their JobIds are still tracked by
  // collectTrackedJobIds (which includes every non-dismissed_in_resolve row).

  // 3. Phase 3.5.3 (2026-06-08) — opportunistic prune of `user_dismissed`
  //    tombstones. The Exports-page "Delete" action transitions rows to
  //    state='user_dismissed' rather than DELETEing so the row's JobId stays
  //    in trackedJobIds and the reconciler won't re-discover the underlying
  //    Resolve render job as a fresh orphan. Once Resolve's queue no longer
  //    holds the JobId (editor cleared the queue, Resolve restarted, etc.),
  //    re-discovery is impossible and the tombstone is safe to hard-DELETE.
  //    Debounced over RECONCILE_DISMISS_THRESHOLD ticks for the same reason
  //    Phase 2 is — a transient queue-rebuild blip shouldn't trigger the
  //    final delete and leave the door open to a re-discovery race. Silent
  //    (no broadcast); the row was already invisible to every UI when the
  //    Delete action set the state.
  let dismissedTombstones;
  try {
    dismissedTombstones = jobsDb.listExportRuns({ state: 'user_dismissed', limit: 500 });
  } catch (_) {
    dismissedTombstones = [];
  }
  for (const tomb of dismissedTombstones) {
    const jobs = Array.isArray(tomb.jobs) ? tomb.jobs : [];
    // A tombstone may carry multiple JobIds (e.g. an orphan row that was
    // re-bound to an editpanel export — rare but possible). Only prune
    // when EVERY JobId on the row has fallen out of Resolve's queue.
    let anyStillLive = false;
    for (const j of jobs) {
      const id = j?.JobId ?? j?.job_id;
      if (id != null && liveJobIds.has(String(id))) { anyStillLive = true; break; }
    }
    // Also handle the (unusual) zero-JobId case — a tombstoned row that for
    // whatever reason has no JobIds can be pruned immediately; there's
    // nothing in Resolve's queue to re-discover.
    if (anyStillLive) {
      userDismissedPruneCounters.delete(tomb.export_id);
      continue;
    }
    const misses = (userDismissedPruneCounters.get(tomb.export_id) || 0) + 1;
    userDismissedPruneCounters.set(tomb.export_id, misses);
    if (misses >= RECONCILE_DISMISS_THRESHOLD) {
      try { jobsDb.deleteExportRun(tomb.export_id); } catch (_) { /* non-fatal */ }
      userDismissedPruneCounters.delete(tomb.export_id);
    }
  }
}

// ── EditPanel ↔ LPOS sign-in (custom URL scheme handling) ──────────────────────
//
// After the user approves on /ep/link in their browser, LPOS redirects to
// `lpos-editpanel://callback#token=...&user=...&machine=...`. The OS routes
// that to this app (we registered the scheme below). The token is delivered
// in the URL hash fragment, not the query string, so it never lands in any
// server access log or browser history.

function handleEpLinkCallback(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    console.error('[ep-link] malformed callback URL:', url);
    return;
  }

  if (parsed.protocol !== `${EP_LINK_SCHEME}:`) return;

  const fragment = parsed.hash.startsWith('#') ? parsed.hash.slice(1) : '';
  const params   = new URLSearchParams(fragment);

  const error   = params.get('error');
  const token   = params.get('token');
  const user    = params.get('user') || '';
  const machine = params.get('machine') || '';

  // Emit a renderer event regardless of outcome — Settings UI listens for this.
  const notify = (payload) => {
    BrowserWindow.getAllWindows().forEach(w => {
      w.webContents.send('ep-link-result', payload);
    });
    if (win) {
      win.show();
      win.focus();
    }
  };

  if (error) {
    console.log('[ep-link] approval denied:', error);
    notify({ ok: false, error });
    return;
  }
  if (!token) {
    console.warn('[ep-link] callback missing token');
    notify({ ok: false, error: 'no_token' });
    return;
  }

  // Persist + reinitialise the LPOS client with the new token.
  if (controlPlane) {
    controlPlane.setPreferences({ epToken: token, epUserEmail: user, epMachineName: machine });
    const prefs = controlPlane.getPreferences();
    lposClient = new LposClient({
      baseUrl: prefs.lposBaseUrl || LPOS_DEFAULT_BASE_URL,
      token:   prefs.epToken     || '',
    });
    console.log(`[ep-link] signed in as ${user} on ${machine}`);
    notify({ ok: true, user, machine });
  } else {
    // Cold-start path: controlPlane not constructed yet — queue and let
    // whenReady drain it once everything is wired.
    pendingEpLinkUrl = url;
  }
}

// Single-instance lock — required on Windows/Linux to receive callback URLs
// via the `second-instance` argv. A no-op on macOS where open-url is used.
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, argv) => {
    const url = argv.find(a => typeof a === 'string' && a.startsWith(`${EP_LINK_SCHEME}://`));
    if (url) handleEpLinkCallback(url);
    if (win) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    }
  });
}

// Register the URL scheme. In development under Electron the `defaultApp` arg
// is needed so the OS associates the script path + electron binary correctly.
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(EP_LINK_SCHEME, process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient(EP_LINK_SCHEME);
}

// macOS: the OS delivers callback URLs via this event whether the app is cold-
// starting or already running.
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (controlPlane) {
    handleEpLinkCallback(url);
  } else {
    pendingEpLinkUrl = url;
  }
});

// Windows/Linux: at cold start the URL is the last argv entry.
{
  const argvUrl = process.argv.find(a => typeof a === 'string' && a.startsWith(`${EP_LINK_SCHEME}://`));
  if (argvUrl) pendingEpLinkUrl = argvUrl;
}

// --- Mark range hotkey ---
// A system-wide shortcut (works while Resolve has focus) that sets In at the playhead and
// Out a fixed number of seconds later on the current timeline. Settings → Mark range.
const MARK_RANGE_DEFAULTS = { hotkey: 'Alt+Shift+M', seconds: 10 };
let markRangeHotkey = null;

function markRangeNotify(body) {
  if (!Notification.isSupported()) return;
  new Notification({ title: 'Mark range', body, silent: true }).show();
}

function markRangeLog(line) {
  console.log(`[mark-range] ${line}`);
  BrowserWindow.getAllWindows().forEach(w => w.webContents.send('helper-message', `[mark-range] ${line}`));
}

async function runMarkRange() {
  const prefs = controlPlane ? controlPlane.getPreferences() : {};
  const seconds = Number(prefs.markRangeSeconds) > 0 ? Number(prefs.markRangeSeconds) : MARK_RANGE_DEFAULTS.seconds;
  markRangeLog(`${markRangeHotkey} pressed: marking ${seconds}s`);
  try {
    const res = await sendWorkerRequest({ cmd: 'mark_range', seconds }, WORKERS.resolve);
    if (res && res.ok === false) throw new Error(res.error?.message || res.error || 'Resolve worker error');
    const d = res?.data || {};
    markRangeLog(`set in ${d.in} out ${d.out} (${d.frames}f); Resolve reads back ${JSON.stringify(d.readback || {})}`);
  } catch (err) {
    const msg = err?.message || err?.error || String(err);
    markRangeLog(`failed: ${msg}`);
    markRangeNotify(msg);
  }
}

// Returns { ok, hotkey, error } so Settings can say when a combo is taken or invalid.
function registerMarkRangeHotkey() {
  if (markRangeHotkey) {
    try { globalShortcut.unregister(markRangeHotkey); } catch (_) {}
    markRangeHotkey = null;
  }
  const prefs = controlPlane ? controlPlane.getPreferences() : {};
  const hotkey = prefs.markRangeHotkey === undefined ? MARK_RANGE_DEFAULTS.hotkey : String(prefs.markRangeHotkey || '');
  if (!hotkey) return { ok: true, hotkey: '' };
  let ok = false;
  try { ok = globalShortcut.register(hotkey, () => { runMarkRange(); }); } catch (_) { ok = false; }
  if (!ok) {
    markRangeLog(`could not register ${hotkey} (taken by another app or invalid)`);
    return { ok: false, hotkey, error: `${hotkey} is in use by another app or isn't a valid shortcut` };
  }
  markRangeHotkey = hotkey;
  markRangeLog(`shortcut ${hotkey} registered`);
  return { ok: true, hotkey };
}

app.whenReady().then(() => {
  recipeCatalog = new RecipeCatalog();

  const template = [
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));

  spawnResolveWorker();
  spawnMediaWorker();
  startHealthChecks();

  jobEngine = new JobEngine({
    sendStepRequest: payload => sendWorkerRequest(payload),
    getProject: () => resolveProject || null,
    forceKillWorker: (worker, reason) => {
      if (worker === WORKERS.media) {
        restartMediaWorker(reason);
      } else {
        const state = workers[worker];
        if (state && state.proc) {
          state.stopping = true;
          state.proc.kill('SIGTERM');
          startWorker(state);
        }
      }
    },
    persistencePath: path.join(app.getPath('userData'), 'jobs.jsonl'),
    mediaConcurrency: Number(process.env.MEDIA_WORKER_CONCURRENCY || 2),
    platformConcurrency: Number(process.env.PLATFORM_WORKER_CONCURRENCY || 2)
  });

  controlPlane = new ControlPlane({
    jobEngine,
    recipeCatalog,
    preferencesPath: path.join(app.getPath('userData'), 'preferences.json'),
    maxEvents: 2000
  });
  jobEngine.subscribe(event => {
    broadcastJobEvent(event);
  });
  jobEngine.resumeRecoverableJobs();
  registerMarkRangeHotkey();

  graphics = createGraphics({
    broadcast: (channel, payload) => BrowserWindow.getAllWindows().forEach(w => w.webContents.send(channel, payload)),
    getPrefs: () => controlPlane.getPreferences(),
    setPrefs: (patch) => controlPlane.setPreferences(patch),
    isPackaged: app.isPackaged,
    appDir: path.join(__dirname, '..'),
    userData: app.getPath('userData'),
    dialog,
    nativeImage
  });

  cutThrough = createCutThrough({
    sendWorkerRequest,
    ingestState: () => { const r = cardIngest && cardIngest.snapshot(); return r ? r.state : null; },
    broadcast: (channel, payload) => BrowserWindow.getAllWindows().forEach(w => w.webContents.send(channel, payload)),
    getPrefs: () => controlPlane.getPreferences(),
    setPrefs: (patch) => controlPlane.setPreferences(patch),
    pythonCmd: PYTHON_CMD,
    ffmpegPath,
    getLpos: () => lposClient,
    isPackaged: app.isPackaged,
    appDir: path.join(__dirname, '..'),
    resourcesDir: process.resourcesPath,
    // a queued Message Batch has ended (any label, open or not): tell the editor, who may be in Resolve
    onBatchEnded: (b) => {
      if (b.inRun || !Notification.isSupported()) return;   // a background shoot: onShootDone says it once it's collected
      const c = b.counts || {};
      const canceled = !c.succeeded && c.canceled > 0;
      const m = b.minutes;
      const took = m == null ? '' : ` · took ${m < 60 ? `${Math.max(1, Math.round(m))} min` : `${Math.floor(m / 60)} h ${Math.round(m % 60)} min`}`;
      const videos = c.succeeded != null && !canceled
        ? (b.requests && b.requests !== b.videos ? `${b.videos} video(s), ${c.succeeded} of ${b.requests} parts` : `${c.succeeded} of ${b.videos} videos`)
        : `${b.videos} videos`;
      const n = new Notification({ title: canceled ? 'Cut-through batch canceled' : 'Cut-through batch ready', body: `${b.label} · ${videos}${took}` });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    },
    // the multicam queue reached the end: every multicam ready to plan (or failed)
    onQueueEnded: (r) => {
      if (!Notification.isSupported()) return;
      const body = `${r.project} · ${r.ready} of ${r.total} ready${r.failed ? ` · ${r.failed} failed` : ''}`;
      const n = new Notification({ title: r.ready ? 'Cut-through queue ready to plan' : 'Cut-through queue stopped', body });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    },
    // the overnight (headless) runs reached the end: plans ready to Build in the morning
    onBuildAllEnded: (r) => {
      if (!Notification.isSupported()) return;
      const fails = r.results.filter((x) => !x.ok).map((x) => `${x.label}: ${x.error}`);
      const body = `${r.built} shoot(s) built${r.failed ? ` · ${r.failed} failed` : ''}${r.skipped ? ` · ${r.skipped} in other projects` : ''}`
        + (fails.length ? `\n${fails.join('\n')}` : '');
      const n = new Notification({ title: r.failed ? 'Cut-through: Build all finished with problems' : 'Cut-through: Build all finished', body });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    },
    // one shoot is done while others still run (the last one is onHeadlessEnded's)
    onShootDone: (r) => {
      if (!r.more || !Notification.isSupported()) return;
      const title = { ready: 'Cut-through: ready to build', approve: 'Cut-through: Plan needs your OK', failed: 'Cut-through: shoot stopped' }[r.status];
      const body = r.status === 'approve' ? `${r.label} · about $${Number(r.estimate || 0).toFixed(2)}`
        : r.status === 'failed' ? `${r.label}: ${r.error || 'failed'}` : r.label;
      const n = new Notification({ title, body });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    },
    onHeadlessEnded: (r) => {
      if (!Notification.isSupported()) return;
      const ok = (r.approve || []).map((a) => `${a.label} · about $${Number(a.estimate || 0).toFixed(2)}`);
      const body = ok.length ? `Plan needs your OK: ${ok.join('; ')}`
        : `${r.ready} of ${r.total} shoot(s) ready${r.failed ? ` · ${r.failed} failed` : ''}`;
      const title = ok.length ? 'Cut-through: Plan needs your OK'
        : r.ready ? 'Cut-through background run: ready to Build' : 'Cut-through background run stopped';
      const n = new Notification({ title, body });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    },
    markRenderJobsOwned: (jobs) => markJobsOwned(jobs),
    // LPOS /editing: one Activity line per cut-through step that ends
    onStepFinished: (e) => {
      if (!jobsDb) return;
      const NAMES = { prep: 'Prep', transcribe: 'Transcribe', plan: 'Plan', build: 'Build', check: 'Check', compare: 'Compare', score: 'Score' };
      const name = NAMES[e.step] || e.step;
      const end = e.status === 'done' ? 'finished' : e.status === 'failed' ? 'failed' : 'cancelled';
      const what = e.label || e.multicam || 'cut-through';
      const done = e.step === 'build' ? `Rough cut built: ${what}`
        : e.step === 'plan' && e.videos ? `Plan ready: ${what}, ${e.videos} ${e.videos === 1 ? 'video' : 'videos'}`
        : `${name} done: ${what}`;
      const title = end === 'finished' ? done
        : end === 'failed' ? `${name} failed: ${what}${e.error ? ` (${String(e.error).slice(0, 120)})` : ''}`
        : `${name} stopped: ${what}`;
      jobsDb.emitEvent(`cut_through.${e.step}.${end}`, {
        title, details: { step: e.step, label: e.label || null, multicam: e.multicam || null, project: e.project || null },
      });
    }
  });

  // --- Result items DB ---
  try {
    jobsDb = new JobsDb(path.join(app.getPath('userData'), 'jobs-history.db'));
    jobsDb.clearStaleAtemLogs();   // mark any interrupted ingest runs from prior session
    jobsDb.clearStaleCardIngestRuns();
    // Exports left rendering/uploading by the previous session: remembered so
    // they resume once Resolve reconnects (see maybeResumeExports).
    pendingResumeIds = jobsDb.clearStaleExportRuns() || [];
    // Phase 3.5: ticking reconciliation against Resolve's render queue. Runs
    // for the entire app lifetime; each tick is a no-op when Resolve isn't
    // connected. See the section block above for the design rationale.
    startReconcileLoop();
  } catch (err) {
    console.error('Failed to open jobs-history.db:', err.message);
  }

  // --- LPOS connectivity ---
  // baseUrl + per-machine token both come from stored preferences. The token
  // is delivered via the lpos-editpanel:// URL scheme after the user completes
  // the /ep/link approval flow. If absent, calls fail with a "not signed in"
  // error until the user signs in from Settings.
  try {
    const prefs = controlPlane.getPreferences();
    lposClient = new LposClient({
      baseUrl: prefs?.lposBaseUrl || LPOS_DEFAULT_BASE_URL,
      token:   prefs?.epToken     || ''
    });
  } catch (_err) {
    lposClient = new LposClient({ baseUrl: LPOS_DEFAULT_BASE_URL });
  }

  // Drain any callback URL the OS delivered before controlPlane existed.
  if (pendingEpLinkUrl) {
    const url = pendingEpLinkUrl;
    pendingEpLinkUrl = null;
    handleEpLinkCallback(url);
  }

  // 10-second heartbeat — pushes current machine state (incl. live jobs) to
  // LPOS, then (window showing only) pulls the other online machines for the
  // Jobs drawer's "Other machines" section. Failures are intentionally silent; LPOS marks us
  // offline after 30s.
  lposHeartbeatTimer = setInterval(async () => {
    if (!lposClient || !lposClient.isConfigured()) {
      setPeers([]);
      return;
    }
    const prefs = controlPlane ? controlPlane.getPreferences() : {};
    const instanceId = os.hostname();
    try {
      const jobs = jobEngine ? jobEngine.listJobs() : [];
      const beat = await lposClient.pushStatus({
        instance_id: instanceId,
        display_name: prefs?.displayName || instanceId,
        resolve_connected: resolveConnected,
        resolve_project: resolveProject || null,
        resolve_timeline: resolveTimeline || null,
        jobs_queued: jobs.filter(j => j.state === 'queued').length,
        jobs_running: jobs.filter(j => j.state === 'running').length,
        active_jobs: collectActiveJobs(jobs),
        app_version: app.getVersion(),
        unassigned_renders: jobsDb ? jobsDb.countUnassignedExports() : null,
        last_problem: lastProblem,
        cut_through: cutThrough && typeof cutThrough.dashboardState === 'function' ? cutThrough.dashboardState() : null
      });
      if (beat && beat.refresh_project_status) readProjectStatus({ refresh: true }).catch(() => {});
      await flushEditingOutbox(instanceId, prefs?.displayName || instanceId);
    } catch (_err) {
      // silent — transient network failures are expected
    }
    // Other machines are only shown on screen, so don't ask while the window is
    // hidden (tray) or minimized. The next beat after it reappears refreshes.
    const windowShowing = BrowserWindow.getAllWindows()
      .some(w => !w.isDestroyed() && w.isVisible() && !w.isMinimized());
    if (!windowShowing) return;
    try {
      const res = await lposClient.getPeers();
      const list = Array.isArray(res?.peers) ? res.peers : [];
      setPeers(list.filter(p => p && p.instanceId !== instanceId));
    } catch (_err) {
      // Older LPOS without /api/ep/peers, or offline: show no other machines.
      setPeers([]);
    }
  }, 10_000);

  // /editing project rings: every few minutes, read the open project's timelines,
  // flags and multicams in the background (helper/project_status.py) and send them
  // to LPOS. Waits while a render or cut-through is using Resolve.
  projectStatusTimer = setInterval(() => { readProjectStatus().catch(() => {}); }, PROJECT_STATUS_EVERY_MS);
  setTimeout(() => { readProjectStatus().catch(() => {}); }, 60_000);

  ipcMain.on('helper-request', (event, payload) => {
    // sendWorkerRequest throws synchronously when the worker isn't running,
    // so we need try-catch here — .catch() alone won't cover synchronous throws.
    try {
      sendWorkerRequest(payload, WORKERS.resolve, event).catch(error => {
        event.reply('helper-response', {
          id: payload && payload.id,
          ok: false,
          data: null,
          error: normalizeError(error),
          metrics: {}
        });
      });
    } catch (error) {
      event.reply('helper-response', {
        id: payload && payload.id,
        ok: false,
        data: null,
        error: normalizeError(error),
        metrics: {}
      });
    }
  });

  ipcMain.handle('jobs:list', async () => ({ ok: true, data: jobEngine.listJobs() }));
  ipcMain.handle('peers:list', async () => ({ ok: true, data: peers }));
  ipcMain.handle('dashboard:snapshot', async () => ({ ok: true, data: controlPlane.buildDashboard() }));
  ipcMain.handle('jobs:get', async (_, jobId) => ({ ok: true, data: jobEngine.getJob(jobId) }));
  // Manual reconnect: tear down the resolve worker so the restart logic
  // brings up a fresh Python process. DaVinciResolveScript's native module
  // can cache a bad scriptapp("Resolve") state in-process — re-sending
  // `cmd: connect` to the same worker hits the same cached failure. Killing
  // the worker forces a clean module reload, which is the only thing short
  // of restarting Resolve that recovers from the sticky state.
  // We reset resolveAutoConnectDone first so the spawn handler re-fires the
  // initial connect against the new process.
  ipcMain.handle('resolve:reconnect', async () => {
    const state = workers[WORKERS.resolve];
    if (!state) return { ok: false, error: 'resolve worker not configured' };
    BrowserWindow.getAllWindows().forEach(w => {
      w.webContents.send('helper-message', '[resolve:reconnect] respawning worker');
    });
    // Manual reconnect is the user saying "I fixed it, try again" — drop
    // the sticky advisory (and the slow-poll delay) so the next spawn gets
    // the normal restart cadence.
    clearResolveAdvisory(state);
    state.crashCount = 0;
    resolveAutoConnectDone = false;
    if (state.restartTimer) {
      clearTimeout(state.restartTimer);
      state.restartTimer = null;
    }
    if (state.proc) {
      // Don't set state.stopping — we WANT the restart machinery to bring
      // it back. The exit handler will call scheduleWorkerRestart for us.
      try { state.proc.kill('SIGTERM'); } catch (_) {}
    } else {
      // Worker isn't running for some reason — start it directly.
      startWorker(state);
    }
    return { ok: true };
  });

  ipcMain.handle('jobs:cancel', async (_, jobId) => jobEngine.cancel(jobId));
  ipcMain.handle('jobs:retry', async (_, jobId) => controlPlane.retryJob(jobId));
  ipcMain.handle('jobs:delete', async (_, jobId) => jobEngine.deleteJob(jobId));
  ipcMain.handle('jobs:prune', async (_, olderThanMs) => jobEngine.pruneOldJobs(olderThanMs));
  ipcMain.handle('recipes:list', async () => ({ ok: true, data: recipeCatalog.list() }));
  ipcMain.handle('recipes:launch', async (_, payload = {}) => {
    const recipeId = payload?.recipeId;
    if (!recipeId) {
      throw new Error('recipeId is required');
    }
    return { ok: true, data: controlPlane.launchRecipe(recipeId, payload.input || {}, payload.options || {}) };
  });

  ipcMain.handle('preferences:get', async () => ({ ok: true, data: controlPlane.getPreferences() }));
  ipcMain.handle('preferences:update', async (_, patch = {}) => {
    const prefs = controlPlane.setPreferences(patch);
    // Reinitialise LPOS client whenever baseUrl or token changes
    if (patch.lposBaseUrl !== undefined || patch.epToken !== undefined) {
      lposClient = new LposClient({
        baseUrl: prefs.lposBaseUrl || LPOS_DEFAULT_BASE_URL,
        token:   prefs.epToken     || ''
      });
    }
    if (patch.markRangeHotkey !== undefined) {
      const reg = registerMarkRangeHotkey();
      return { ok: true, data: prefs, markRange: reg };
    }
    return { ok: true, data: prefs };
  });
  ipcMain.handle('mark-range:status', async () => ({
    ok: true,
    data: { hotkey: markRangeHotkey, defaults: MARK_RANGE_DEFAULTS }
  }));

  ipcMain.handle('dialog:pickFolder', async () => {
    const result = await dialog.showOpenDialog({ properties: ['openDirectory'] });
    if (result.canceled || !Array.isArray(result.filePaths) || result.filePaths.length === 0) {
      return { canceled: true };
    }
    return { canceled: false, folderPath: result.filePaths[0] };
  });

  ipcMain.handle('fs:readFile', (_, p) => fs.promises.readFile(p, 'utf8'));
  ipcMain.handle('fs:writeFile', (_, p, data) => fs.promises.writeFile(p, data, 'utf8'));
  ipcMain.handle('fs:stat', (_, p) => fs.promises.stat(p));

  ipcMain.handle('spellcheck:misspellings', misspellings);
  ipcMain.handle('spellcheck:suggestions', suggestions);
  ipcMain.handle('spellcheck:list-allowlist', listAllowlist);
  ipcMain.handle('spellcheck:add-word', addAllowWord);
  ipcMain.handle('spellcheck:remove-word', removeAllowWord);

  // --- Result items IPC ---
  // Stores per-item reviewable state in SQLite so reviews survive restarts.

  ipcMain.handle('results:init', (_event, jobId, itemType, label, items, scope = {}) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return jobsDb.initRun(jobId, itemType, label, Array.isArray(items) ? items : [], scope || {});
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('results:list-runs', (_event, limit = 20) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return { ok: true, data: jobsDb.listRuns(Number(limit)) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('results:get-items', (_event, jobId) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return { ok: true, data: jobsDb.getItems(jobId) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('results:resolve-item', (_event, jobId, itemKey, resolution) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return jobsDb.resolveItem(jobId, itemKey, resolution);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('results:skip-item', (_event, jobId, itemKey) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return jobsDb.skipItem(jobId, itemKey);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('results:reopen-item', (_event, jobId, itemKey) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return jobsDb.reopenItem(jobId, itemKey);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('results:reset-run', (_event, jobId) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return jobsDb.resetRun(jobId);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('results:delete-run', (_event, jobId) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return jobsDb.deleteRun(jobId);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('results:prune-runs', (_event, olderThanMs) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return jobsDb.pruneRuns(olderThanMs);
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.on('app:quit', () => {
    isQuitting = true;
    app.quit();
  });

  // ── Custom window controls (frameless app) ───────────────────────────
  // Three buttons in the renderer's top-left island fade in on hover and
  // route here. Close mirrors the existing OS-close behavior (hide to tray,
  // app stays alive). Minimize is just minimize. toggle-anchor flips the
  // right-edge persistent panel mode — see the anchor state block near
  // createWindow() for the geometry + always-on-top + fullscreen-space
  // wiring it composes.

  ipcMain.on('window:close', () => {
    if (win && !win.isDestroyed()) win.hide();
  });

  ipcMain.on('window:minimize', () => {
    if (win && !win.isDestroyed()) win.minimize();
  });

  ipcMain.handle('window:toggle-anchor', async () => {
    if (isAnchored) disableAnchor(); else enableAnchor();
    return { ok: true, data: { isAnchored, anchoredWidth: getAnchoredWidth() } };
  });

  ipcMain.handle('window:get-anchor-state', async () => ({
    ok: true,
    data: { isAnchored, anchoredWidth: getAnchoredWidth() }
  }));

  // --- LPOS IPC handlers ---
  // Used by the renderer to query LPOS data (projects, notes, comments, health).
  // All calls proxy through LposClient which adds the X-EP-Token header.

  ipcMain.handle('lpos:signin-start', async () => {
    try {
      const prefs    = controlPlane.getPreferences();
      const baseUrl  = (prefs.lposBaseUrl || LPOS_DEFAULT_BASE_URL).replace(/\/$/, '');
      const machine  = prefs.displayName || os.hostname();
      const url = `${baseUrl}/ep/link`
        + `?machine=${encodeURIComponent(machine)}`
        + `&callback=${encodeURIComponent(EP_LINK_CALLBACK)}`;
      await shell.openExternal(url);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:signout', async () => {
    try {
      controlPlane.setPreferences({ epToken: '', epUserEmail: '', epMachineName: '' });
      const prefs = controlPlane.getPreferences();
      lposClient = new LposClient({
        baseUrl: prefs.lposBaseUrl || LPOS_DEFAULT_BASE_URL,
        token: ''
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:health', async () => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    try {
      const data = await lposClient.checkHealth();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:projects', async () => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    try {
      const data = await lposClient.listProjects();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Which LPOS projects a Resolve project feeds (status bar project name →
  // ProjectLinkOverlay). Kept in LPOS so every machine sees the same link.
  // `suggested` = the project cut-through's slate uses, ticked before any link.
  ipcMain.handle('lpos:project-links-get', async (_, resolveProject) => {
    if (!lposClient || !lposClient.isConfigured()) return { ok: false, error: 'LPOS not configured' };
    try {
      const data = await lposClient.getProjectLinks(String(resolveProject || ''));
      const prefs = controlPlane ? controlPlane.getPreferences() : {};
      const slate = ((prefs?.cutThrough || {}).lposProjects || {})[resolveProject] || null;
      return { ok: true, data: { projects: data?.projects || [], suggested: slate && slate.id ? String(slate.id) : null } };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:project-links-set', async (_, resolveProject, projectIds) => {
    if (!lposClient || !lposClient.isConfigured()) return { ok: false, error: 'LPOS not configured' };
    try {
      const ids = Array.isArray(projectIds) ? projectIds.map(String) : [];
      const data = await lposClient.setProjectLinks(String(resolveProject || ''), ids);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:project', async (_, projectId) => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    try {
      const data = await lposClient.getProject(projectId);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:project-assets', async (_, projectId) => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    try {
      const data = await lposClient.listProjectAssets(projectId);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:project-notes', async (_, projectId) => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    try {
      const data = await lposClient.getProjectNotes(projectId);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:asset-comments', async (_, projectId, assetId) => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    try {
      const data = await lposClient.getAssetComments(projectId, assetId);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // ─── Feature requests / Wish List ──────────────────────────────────────────
  // Editors file feature requests from the Feedback button; the LPOS owner
  // reviews them in the dashboard Wish List. The list is shared LPOS-side, so
  // every EditPanel instance sees the same requests + status.
  ipcMain.handle('lpos:wishes-list', async () => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    try {
      const data = await lposClient.listWishes();
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('lpos:wishes-create', async (_, payload) => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    const title = (payload && payload.title || '').trim();
    if (!title) {
      return { ok: false, error: 'A title is required' };
    }
    try {
      // Stamp the submitting machine so the dashboard shows which editor raised
      // it. Prefer the user's configured display name, fall back to hostname.
      const prefs = controlPlane ? controlPlane.getPreferences() : {};
      const instance = (prefs && (prefs.displayName || prefs.epMachineName)) || os.hostname();
      const data = await lposClient.createWish({
        title,
        description: (payload && payload.description || '').trim() || undefined,
        instance
      });
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // ─── Phase 5c.3 + 5c.5 (2026-06-02): Pull comments → place markers ────────
  // One-click sync from the Edit tab. Auto-discovers which LPOS projects the
  // current Resolve project's timelines were uploaded to via the editorial_links
  // tether — no name-matching guesswork — and reconciles comment markers per
  // timeline against the unresolved LPOS comment set.
  //
  // Two modes:
  //   - Scoped:   pullComments(projectId, …)   — restrict to one LPOS project
  //   - Discover: pullComments(null, …)        — fan across all LPOS projects
  //                                              user can see; UI default
  ipcMain.handle('lpos:pull-comments', async (_, projectId, options = {}) => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }

    try {
      // 1. Build the asset pool. Each entry: {asset, projectId, projectName}.
      //    In scoped mode the pool is one LPOS project's assets. In discover
      //    mode we ask Resolve for the current project's timeline uids, then
      //    walk every LPOS project the user can see and keep assets whose
      //    editpanelRender.timelineUid is in the wanted set.
      let pool = [];
      let scopeKind;
      let scopeLabel;
      let scannedCount = null;       // total timelines walked in current Resolve project
      let resolveProjectName = null; // for the summary card

      if (projectId && typeof projectId === 'string') {
        scopeKind = 'scoped';
        scopeLabel = options.projectName || projectId;
        const resp = await lposClient.listProjectAssets(projectId);
        const items = Array.isArray(resp?.assets) ? resp.assets : [];
        pool = items.map(a => ({ asset: a, projectId, projectName: options.projectName || null }));
      } else {
        scopeKind = 'discover';

        // 1a. Ask Resolve for the current project's timelines so we know which
        //     uids to look for in LPOS. No name match anywhere — uids only.
        let timelinesPayload;
        try {
          const res = await sendWorkerRequest({ cmd: 'list_timelines' }, WORKERS.resolve);
          timelinesPayload = (res && res.data) || {};
        } catch (err) {
          return { ok: false, error: `Couldn't read Resolve timelines: ${err?.error?.message || err?.message || err}` };
        }
        resolveProjectName = timelinesPayload.project_name || null;
        scopeLabel = resolveProjectName || 'Current Resolve project';
        const timelines = Array.isArray(timelinesPayload.timelines) ? timelinesPayload.timelines : [];
        scannedCount = timelines.length;
        const wantedUids = new Set(
          timelines.map(t => t && t.uid).filter(uid => typeof uid === 'string' && uid)
        );

        if (wantedUids.size === 0) {
          return {
            ok: true,
            data: {
              jobId: null, timelines: [], totalPlaced: 0, totalRemoved: 0, totalKept: 0,
              message: timelines.length === 0
                ? 'No timelines in the current Resolve project.'
                : 'Timelines have no unique IDs (Resolve build pre-19). Comment markers require GetUniqueId support.',
            }
          };
        }

        // 1b. Fan across LPOS projects. Tolerate the {projects: [...]} /
        //     {data: {projects}} / plain array shapes the existing listProjects
        //     IPC may return.
        let lposProjects;
        try {
          const resp = await lposClient.listProjects();
          const payload = resp?.data ?? resp;
          lposProjects = Array.isArray(payload)
            ? payload
            : Array.isArray(payload?.projects) ? payload.projects : [];
        } catch (err) {
          return { ok: false, error: `Couldn't list LPOS projects: ${err?.message || err}` };
        }

        for (const proj of lposProjects) {
          if (!proj || !proj.projectId) continue;
          let items = [];
          try {
            const resp = await lposClient.listProjectAssets(proj.projectId);
            items = Array.isArray(resp?.assets) ? resp.assets : [];
          } catch (_) {
            continue; // one project failing shouldn't kill the whole pull
          }
          for (const asset of items) {
            const er = asset && asset.editpanelRender;
            if (!er || !er.timelineUid) continue;
            if (!wantedUids.has(er.timelineUid)) continue;
            pool.push({ asset, projectId: proj.projectId, projectName: proj.name || null });
          }
        }
      }

      // 2. Group by timelineUid, keeping EVERY asset tethered to that uid
      //    (newest render first), not just the newest one.
      //
      //    The old code kept only the latest asset per uid on the theory that
      //    "comments live on the current cut". They don't: a re-render that
      //    lands as a separate LPOS asset leaves the reviewer's notes on the
      //    asset they were actually watching, and that asset then dropped out
      //    of the pull entirely. Same class of miss as the version drift the
      //    LPOS route now handles internally — one uid can fan out to several
      //    assets, each of which can carry several versions of comments.
      const entriesByUid = new Map();
      for (const entry of pool) {
        const er = entry.asset.editpanelRender;
        if (!er || !er.timelineUid) continue;
        const list = entriesByUid.get(er.timelineUid) || [];
        list.push(entry);
        entriesByUid.set(er.timelineUid, list);
      }
      // Newest render first per uid — the first entry supplies the timeline's
      // display metadata (fps, start TC, name) and wins ties on duplicate
      // comment ids during the merge below.
      for (const list of entriesByUid.values()) {
        list.sort((a, b) => (Date.parse(b.asset.editpanelRender.renderedAt) || 0)
                          - (Date.parse(a.asset.editpanelRender.renderedAt) || 0));
      }

      if (entriesByUid.size === 0) {
        return {
          ok: true,
          data: {
            jobId: null, timelines: [], totalPlaced: 0, totalRemoved: 0, totalKept: 0,
            message: scopeKind === 'scoped'
              ? 'No editpanel-rendered assets found in this LPOS project.'
              : "None of this Resolve project's timelines have been uploaded to LPOS yet. Export one from the Deliver tab first.",
          }
        };
      }

      // 3. Per-timeline reconcile. Serial — resolve worker single-threaded.
      const timelineResults = [];
      const involvedProjectNames = new Set();
      for (const [timelineUid, entries] of entriesByUid.entries()) {
        const entry = entries[0];               // newest render — timeline metadata source
        const er = entry.asset.editpanelRender;
        for (const e of entries) {
          if (e.projectName) involvedProjectNames.add(e.projectName);
        }

        const result = {
          timelineUid,
          timelineName: er.timelineName || '',
          assetId: entry.asset.assetId,
          lposProjectId: entry.projectId,
          lposProjectName: entry.projectName,
          fps: er.timelineFps,
          timelineStartTimecode: er.timelineStartTimecode || null,
          // 5c.7: placed/removed/kept are now arrays of comment records (not
          // just counts) so the CommentPullReport renderer can show the
          // editor exactly which comments landed where.
          placed: [],
          removed: [],
          kept: [],
          skipped: [],
          unresolvedCount: 0,
          generalCommentsSkipped: 0,
          // How many of this timeline's unresolved comments came from a cut
          // other than the current one (an older asset for this uid, or an
          // older version of the same asset). Surfaced in the report so the
          // editor knows a marker may already have been actioned.
          olderCutCount: 0,
          // Every LPOS asset consulted for this timeline, newest render first.
          assetIds: entries.map(e => e.asset.assetId),
          assetErrors: [],
          error: null,
        };

        try {
          // Merge the comment sets of EVERY asset tethered to this timeline.
          // Deduped by LPOS comment id (the marker tag) with the
          // newest render winning, since `entries` is newest-first. One asset
          // failing must not lose the others' comments — record and continue.
          const byCommentId = new Map();
          for (const e of entries) {
            let resp;
            try {
              resp = await lposClient.getAssetComments(e.projectId, e.asset.assetId);
            } catch (err) {
              result.assetErrors.push({
                assetId: e.asset.assetId,
                error: (err && (err.error?.message || err.message)) || String(err),
              });
              continue;
            }
            const list = Array.isArray(resp?.comments) ? resp.comments : [];
            for (const c of list) {
              if (!c || !c.id) continue;
              if (byCommentId.has(c.id)) continue;
              byCommentId.set(c.id, { ...c, sourceAssetId: e.asset.assetId });
            }
          }
          // Every asset we asked failed — surface it rather than reporting a
          // clean "no comments" run.
          if (byCommentId.size === 0 && result.assetErrors.length === entries.length) {
            throw new Error(result.assetErrors[0].error);
          }

          const allComments = Array.from(byCommentId.values());
          const unresolved = allComments.filter(c => !c.completed);
          const formatted = unresolved.map(c => _formatTargetComment(c, entry.asset.assetId));
          result.unresolvedCount = unresolved.length;
          result.generalCommentsSkipped = formatted.filter(c => c === null).length;
          result.olderCutCount = unresolved.filter(c => _isOlderCutComment(c, entry.asset.assetId)).length;
          const targetComments = formatted.filter(c => c !== null);

          // Index target_comments by commentId so we can decorate placed/kept
          // records returned by the helper with the rich comment data
          // (author, full text, replies) for the report UI. Also index the
          // ORIGINAL raw LPOS comment so the report can show author avatar
          // and the un-mangled text/replies separately.
          // Both maps key on the LPOS comment id (commentId), since that's
          // what the sync helper echoes back in placed/kept/removed records.
          const targetByCid = new Map(targetComments.map(t => [t.commentId, t]));
          const rawByCid = new Map(
            unresolved.filter(c => c && c.id).map(c => [c.id, c])
          );

          const syncRes = await sendWorkerRequest({
            cmd: 'sync_comment_markers',
            timeline_uid: timelineUid,
            fps: er.timelineFps,
            target_comments: targetComments,
          }, WORKERS.resolve);
          const syncData = (syncRes && syncRes.data) || {};

          if (syncData.result === false) {
            result.error = syncData.reason || 'sync_failed';
          } else {
            const decorate = (rec) => {
              const cid = rec && rec.commentId;
              const target = cid ? targetByCid.get(cid) : null;
              const raw = cid ? rawByCid.get(cid) : null;
              return {
                commentId: cid || null,
                frame: typeof rec?.frame === 'number' ? rec.frame : null,
                // Target shape carries the marker name/note we computed; raw
                // carries the un-flattened LPOS fields for richer display.
                timestamp_s: target?.timestamp_s ?? (raw?.timestamp ?? null),
                duration_s:  target?.duration_s  ?? (raw?.duration  ?? null),
                text:        raw?.text ?? '',
                authorName:  raw?.authorName ?? '',
                authorAvatar: raw?.authorAvatar ?? null,
                createdAt:   raw?.createdAt ?? null,
                replies:     Array.isArray(raw?.replies) ? raw.replies : [],
                // Provenance so the report can badge a note that came from an
                // older cut rather than the render currently on this timeline.
                versionNumber: target?.versionNumber ?? (typeof raw?.versionNumber === 'number' ? raw.versionNumber : null),
                olderCut:      target?.olderCut ?? false,
                sourceAssetId: raw?.sourceAssetId ?? null,
              };
            };
            // 'removed' records have no target/raw data — the comment isn't in
            // the current unresolved LPOS set. Pass through commentId+frame; the
            // report shows "Removed: <commentId> (no longer in LPOS)".
            const passThrough = (rec) => ({
              commentId: rec?.commentId || null,
              frame: typeof rec?.frame === 'number' ? rec.frame : null,
            });

            result.placed  = Array.isArray(syncData.placed)  ? syncData.placed.map(decorate)    : [];
            result.removed = Array.isArray(syncData.removed) ? syncData.removed.map(passThrough): [];
            result.kept    = Array.isArray(syncData.kept)    ? syncData.kept.map(decorate)      : [];
            result.skipped = Array.isArray(syncData.skipped) ? syncData.skipped : [];
            if (typeof syncData.timeline_name === 'string' && syncData.timeline_name) {
              result.timelineName = syncData.timeline_name;
            }
          }
        } catch (err) {
          result.error = (err && (err.error?.message || err.message)) || String(err);
        }

        timelineResults.push(result);
      }

      // 3a. Phase 5c.8 (2026-06-02): flag the MediaPoolItems for any timeline
      //     that had comment activity (placed or kept) with the configured
      //     color, so the editor can sort the bin by Flag in Resolve and jump
      //     straight to the cuts that need attention. Best-effort — failure
      //     here doesn't kill the result_run write.
      const FLAG_COLOR = 'Sand';
      let flagResult = null;
      const flaggableUids = timelineResults
        .filter(r => r.placed.length > 0 || r.kept.length > 0)
        .map(r => r.timelineUid);
      if (flaggableUids.length > 0) {
        try {
          const flagRes = await sendWorkerRequest({
            cmd: 'flag_timelines',
            timeline_uids: flaggableUids,
            color: FLAG_COLOR,
          }, WORKERS.resolve);
          flagResult = (flagRes && flagRes.data) || null;
        } catch (_) { /* non-fatal */ }
      }

      // 4. Persist a result_run. Label includes the involved LPOS project
      //    name(s) so JobPanel shows where comments came from regardless of
      //    Resolve↔LPOS naming mismatch.
      const jobId = `comments-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const totalPlaced  = timelineResults.reduce((s, r) => s + r.placed.length, 0);
      const totalRemoved = timelineResults.reduce((s, r) => s + r.removed.length, 0);
      const totalKept    = timelineResults.reduce((s, r) => s + r.kept.length, 0);
      const totalSkipped = timelineResults.reduce((s, r) => s + (Array.isArray(r.skipped) ? r.skipped.length : 0), 0);
      const totalOlderCut = timelineResults.reduce((s, r) => s + (r.olderCutCount || 0), 0);
      const totalAssetsScanned = timelineResults.reduce((s, r) => s + (Array.isArray(r.assetIds) ? r.assetIds.length : 0), 0);
      const involved = Array.from(involvedProjectNames).filter(Boolean);
      const projectLabel = involved.length === 0
        ? scopeLabel
        : involved.length === 1
          ? involved[0]
          : `${involved.length} LPOS projects`;
      // Label intentionally compact — no equation. Counts live in the report's
      // summary chips. JobPanel surfaces this as "Comment pull - <project>".
      const label = `Comment pull - ${projectLabel}`;
      if (jobsDb && (totalPlaced > 0 || totalRemoved > 0)) {
        const bits = [];
        if (totalPlaced) bits.push(`${totalPlaced} ${totalPlaced === 1 ? 'comment' : 'comments'} placed as markers`);
        if (totalRemoved) bits.push(`${totalRemoved} removed`);
        jobsDb.emitEvent('markers.pulled', {
          title: `${bits.join(', ')} (${projectLabel})`,
          projectId: typeof projectId === 'string' ? projectId : null,
          details: { placed: totalPlaced, removed: totalRemoved, kept: totalKept, skipped: totalSkipped },
        });
      }
      // Why a failed save matters: without the run row the Jobs panel has
      // nothing to list, so the editor can't open the report. Surface it.
      let saveError = jobsDb ? null : 'Jobs history database is not open';
      if (jobsDb) {
        try {
          // 5c.7: always write a __summary__ row carrying the aggregate stats
          // (scanned, matched, totals, involved projects) so the
          // CommentPullReport renderer can show the editor a one-page report
          // even when no per-timeline rows landed (e.g. "scanned 14, none had
          // comments"). Per-timeline rows only follow for timelines with any
          // activity or error — empty rows are still pure noise.
          const summaryItem = {
            key: '__summary__',
            data: {
              kind: 'summary',
              scope: scopeKind,
              resolveProject: resolveProjectName,
              scannedCount,                       // null in scoped mode
              matchedCount: entriesByUid.size,
              totalPlaced, totalRemoved, totalKept, totalSkipped,
              // Fanout stats: how many LPOS assets backed those timelines, and
              // how many notes came from a cut other than the current one.
              totalAssetsScanned, totalOlderCut,
              involvedProjectNames: involved,
              generatedAt: new Date().toISOString(),
              // 5c.8: flag aggregate so the report can tell the editor to sort
              // the bin by Flag color in Resolve.
              flagColor: FLAG_COLOR,
              flagged: flagResult && Array.isArray(flagResult.flagged) ? flagResult.flagged : [],
              flagMissing: flagResult && Array.isArray(flagResult.missing) ? flagResult.missing : [],
            }
          };
          const timelineItems = timelineResults
            .filter(r => r.placed.length > 0 || r.removed.length > 0 || r.kept.length > 0
                      || (Array.isArray(r.skipped) && r.skipped.length > 0)
                      || (Array.isArray(r.assetErrors) && r.assetErrors.length > 0)
                      || r.error)
            .map(r => ({ key: r.timelineUid, data: { kind: 'timeline', ...r } }));
          // project_name = the Resolve project the pull ran in, so the Jobs
          // drawer can file it under "This project" (the label keeps the LPOS side).
          jobsDb.initRun(jobId, 'comment_pull', label, [summaryItem, ...timelineItems], { projectName: resolveProjectName || resolveProject || projectLabel });
        } catch (err) {
          saveError = err?.message || String(err);
          console.error('[pull-comments] could not save the Jobs run:', saveError);
        }
      }

      return {
        ok: true,
        data: {
          jobId: saveError ? null : jobId,
          saveError,
          timelines: timelineResults,
          scannedCount,
          matchedCount: entriesByUid.size,
          totalAssetsScanned,
          totalOlderCut,
          totalPlaced,
          totalRemoved,
          totalKept,
          totalSkipped,
          involvedProjectNames: involved,
          scope: scopeKind,
          flagColor: FLAG_COLOR,
          flaggedCount: flagResult && Array.isArray(flagResult.flagged) ? flagResult.flagged.length : 0,
        }
      };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });

  // Phase 5c.10 (2026-06-03): per-comment Jump button in CommentPullReport.
  // Switches Resolve to the target timeline and moves the playhead to the
  // comment's marker frame in one call. Surfaces timeline_not_found cleanly
  // so the renderer can tell the editor what went wrong.
  ipcMain.handle('comments:focus', async (_, payload = {}) => {
    const { timelineUid, frame, commentId } = payload;
    if (typeof timelineUid !== 'string' || !timelineUid) {
      return { ok: false, error: 'timelineUid is required' };
    }
    if (typeof frame !== 'number' || !Number.isFinite(frame)) {
      return { ok: false, error: 'frame must be a number' };
    }
    try {
      const res = await sendWorkerRequest({
        cmd: 'focus_comment',
        timeline_uid: timelineUid,
        frame,
        // Lets the worker find the marker's current spot (ripple edits move it).
        ...(typeof commentId === 'string' && commentId ? { comment_id: commentId } : {}),
      }, WORKERS.resolve);
      return { ok: true, data: (res && res.data) || {} };
    } catch (err) {
      return { ok: false, error: err?.error?.message || err?.message || String(err) };
    }
  });

  // Phase 5c.10 (2026-06-03): per-comment Mark done button. Writes the
  // completion to the LPOS comments system, then immediately removes the
  // local marker so the timeline visual state stays in sync with the report.
  // Local marker removal is best-effort — the upstream write is the source
  // of truth, and the next Pull Comments would clean up regardless.
  ipcMain.handle('comments:set-completed', async (_, payload = {}) => {
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not configured' };
    }
    const { projectId, assetId, commentId, completed, timelineUid, reportJobId } = payload;
    if (typeof projectId !== 'string' || !projectId)  return { ok: false, error: 'projectId is required' };
    if (typeof assetId   !== 'string' || !assetId)    return { ok: false, error: 'assetId is required' };
    if (typeof commentId !== 'string' || !commentId)  return { ok: false, error: 'commentId is required' };
    if (typeof completed !== 'boolean')               return { ok: false, error: 'completed must be a boolean' };

    let upstream;
    try {
      upstream = await lposClient.setCommentCompleted(projectId, assetId, commentId, completed);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }

    // Now reconcile the local marker. When marking COMPLETED, drop the
    // marker; when reopening, do nothing here — the next Pull Comments will
    // re-add it since it'll be back in target.
    let localMarkerDeleted = false;
    if (completed === true && typeof timelineUid === 'string' && timelineUid) {
      try {
        const res = await sendWorkerRequest({
          cmd: 'delete_comment_marker',
          timeline_uid: timelineUid,
          comment_id: commentId,
        }, WORKERS.resolve);
        const d = (res && res.data) || {};
        localMarkerDeleted = !!d.deleted;
      } catch (_) { /* non-fatal */ }
    }

    // Remember it on the saved Pull Comments report so reopening the report
    // (e.g. after a restart) still shows it done. Report items are keyed by
    // timelineUid.
    if (jobsDb && typeof reportJobId === 'string' && reportJobId && typeof timelineUid === 'string' && timelineUid) {
      try {
        jobsDb.setItemCommentCompleted(reportJobId, timelineUid, commentId, completed);
      } catch (err) {
        console.warn('[comments:set-completed] could not save to report:', err?.message || err);
      }
    }

    return {
      ok: true,
      data: { ...upstream, localMarkerDeleted }
    };
  });

  // lpos:b2-sync-* IPC handlers removed 2026-05-27 — see LPOS /settings/storage.

  // Edit page: hide / show cut-through's markers, so review comments stand out.
  const markerVisibility = require('./workers/marker_visibility').createMarkerVisibility({
    send: (payload) => sendWorkerRequest(payload, WORKERS.resolve),
    dir: path.join(app.getPath('userData'), 'hidden-markers'),
    onProgress: (p) => BrowserWindow.getAllWindows().forEach((w) => w.webContents.send('ct-markers:progress', p)),
  });
  const markerCall = (fn) => async (_e, arg) => {
    try {
      return { ok: true, data: await fn(arg) };
    } catch (err) {
      return { ok: false, error: err?.error?.message || err?.message || String(err?.error || err) };
    }
  };
  ipcMain.handle('ct-markers:state', markerCall(() => markerVisibility.state()));
  ipcMain.handle('ct-markers:set-hidden', markerCall((hidden) => markerVisibility.set(Boolean(hidden))));

  // --- Cut-through (beta) IPC ---
  // Every call returns { ok, data: snapshot } or { ok: false, error }; live
  // state is pushed on 'cut-through:update'. Long steps resolve when done.
  const ctCall = (fn) => async (_e, arg = {}) => {
    try {
      return { ok: true, data: await fn(arg || {}) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err), data: cutThrough.snapshot() };
    }
  };
  ipcMain.handle('graphics:call', async (_e, { method, args } = {}) => {
    try {
      return { ok: true, data: await graphics.call(method, args) };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  });
  ipcMain.handle('cut-through:state', ctCall(() => cutThrough.snapshot()));
  ipcMain.handle('cut-through:list-multicams', ctCall(() => cutThrough.listMulticams()));
  ipcMain.handle('cut-through:select', ctCall((a) => cutThrough.select(a)));
  ipcMain.handle('cut-through:queue-add', ctCall((a) => cutThrough.queueAdd(a)));
  ipcMain.handle('cut-through:queue-remove', ctCall((a) => cutThrough.queueRemove(a)));
  ipcMain.handle('cut-through:queue-clear', ctCall(() => cutThrough.queueClear()));
  ipcMain.handle('cut-through:queue-run', ctCall(() => cutThrough.queueRun()));
  ipcMain.handle('cut-through:queue-stop', ctCall(() => cutThrough.queueStop()));
  ipcMain.handle('cut-through:headless-add', ctCall((a) => cutThrough.headlessAdd(a)));
  ipcMain.handle('cut-through:headless-remove', ctCall((a) => cutThrough.headlessRemove(a)));
  ipcMain.handle('cut-through:headless-finish', ctCall((a) => cutThrough.headlessFinish(a)));
  ipcMain.handle('cut-through:headless-redo', ctCall((a) => cutThrough.headlessRedo(a)));
  ipcMain.handle('cut-through:headless-move', ctCall((a) => cutThrough.headlessMove(a)));
  ipcMain.handle('cut-through:headless-run', ctCall((a) => cutThrough.headlessRun(a)));
  ipcMain.handle('cut-through:probe-audio', ctCall((a) => cutThrough.probeAudio(a)));
  ipcMain.handle('cut-through:headless-from-ingest', ctCall((a) => cutThrough.headlessFromIngest(a)));
  ipcMain.handle('cut-through:headless-build-all', ctCall((a) => cutThrough.headlessBuildAll(a)));
  ipcMain.handle('cut-through:headless-approve', ctCall((a) => cutThrough.headlessApprove(a)));
  ipcMain.handle('cut-through:headless-stop', ctCall(() => cutThrough.headlessStop()));
  // New cut-through, a webinar: its recording (one or more files), and its script
  ipcMain.handle('cut-through:pick-recording', ctCall(async () => {
    const res = await dialog.showOpenDialog({ title: 'Webinar recording', properties: ['openFile', 'multiSelections'],
      filters: [{ name: 'Audio or video', extensions: ['wav', 'bwf', 'mp3', 'm4a', 'aac', 'aif', 'aiff', 'flac', 'mp4', 'mov', 'm4v', 'mkv', 'mxf'] }] });
    return res.canceled ? [] : res.filePaths;
  }));
  ipcMain.handle('cut-through:pick-script', ctCall(async () => {
    const res = await dialog.showOpenDialog({ title: 'Script', properties: ['openFile'], filters: [{ name: 'Script', extensions: ['docx', 'txt', 'md'] }] });
    return res.canceled ? null : res.filePaths[0];
  }));
  ipcMain.handle('cut-through:scan-folder', ctCall((a) => cutThrough.scanFolder(a)));
  ipcMain.handle('cut-through:settings', ctCall((a) => cutThrough.updateSettings(a)));
  ipcMain.handle('cut-through:check-setup', ctCall(() => cutThrough.checkSetup()));
  ipcMain.handle('cut-through:install-pack', ctCall(() => cutThrough.installPack()));
  ipcMain.handle('cut-through:test-pack', ctCall(() => cutThrough.testPack()));
  ipcMain.handle('cut-through:angle-rules', ctCall((a) => cutThrough.saveAngleRules(a)));
  ipcMain.handle('cut-through:run-folder', ctCall((a) => cutThrough.setRunFolder(a)));
  ipcMain.handle('cut-through:prep', ctCall((a) => cutThrough.runPrep(a)));
  ipcMain.handle('cut-through:transcribe', ctCall((a) => cutThrough.runTranscribe(a)));
  ipcMain.handle('cut-through:cancel', ctCall(() => cutThrough.cancel()));
  ipcMain.handle('cut-through:plan', ctCall((a) => cutThrough.runPlan(a)));
  ipcMain.handle('cut-through:use-plan', ctCall(() => cutThrough.useExistingPlan()));
  ipcMain.handle('cut-through:read-marks', ctCall(() => cutThrough.readMarks()));
  ipcMain.handle('cut-through:build', ctCall((a) => cutThrough.runBuild(a)));
  ipcMain.handle('cut-through:check', ctCall((a) => cutThrough.runCheck(a)));
  ipcMain.handle('cut-through:score', ctCall(() => cutThrough.runScore()));
  ipcMain.handle('cut-through:compare', ctCall((a) => cutThrough.runCompare(a)));
  ipcMain.handle('cut-through:lpos-projects', ctCall(() => cutThrough.listLposProjects()));
  ipcMain.handle('cut-through:find-videos', ctCall((a) => cutThrough.findVideos(a)));
  // narration: pick the manuscript (Word or text) — clear: true drops it (one part, no script)
  ipcMain.handle('cut-through:set-manuscript', ctCall(async (a) => {
    if (a && a.clear) return cutThrough.setManuscript({ file: null });
    const res = await dialog.showOpenDialog({ title: 'Manuscript', properties: ['openFile'],
      filters: [{ name: 'Manuscript', extensions: ['docx', 'txt', 'md'] }] });
    if (res.canceled || !res.filePaths.length) return cutThrough.snapshot();
    return cutThrough.setManuscript({ file: res.filePaths[0] });
  }));
  ipcMain.handle('cut-through:read-slate', ctCall((a) => cutThrough.readSlate({ useClaude: Boolean(a && a.useClaude) })));
  ipcMain.handle('cut-through:set-slate-angle', ctCall((a) => cutThrough.setSlateAngle(a && a.angle)));
  ipcMain.handle('cut-through:slate-frame', ctCall((a) => cutThrough.slateFrame({ index: a && a.index })));
  ipcMain.handle('cut-through:set-slate-box', ctCall((a) => cutThrough.setSlateBox((a && a.box) || null)));
  ipcMain.handle('cut-through:name-multicam-timelines', ctCall((a) => cutThrough.nameMulticamTimelines(a)));
  ipcMain.handle('cut-through:update-video', ctCall((a) => cutThrough.updateVideo(a && a.id, a && a.patch)));
  ipcMain.handle('cut-through:join-videos', ctCall((a) => cutThrough.joinVideos((a && a.ids) || [])));
  ipcMain.handle('cut-through:split-video', ctCall((a) => cutThrough.splitVideo(a && a.id)));
  ipcMain.handle('cut-through:add-marked-video', ctCall(() => cutThrough.addMarkedVideo()));
  ipcMain.handle('cut-through:find-from-markers', ctCall(() => cutThrough.findFromMarkers()));
  ipcMain.handle('cut-through:find-without-markers', ctCall(() => cutThrough.findWithoutMarkers()));
  ipcMain.handle('cut-through:plan-videos', ctCall((a) => cutThrough.planVideos(a)));
  ipcMain.handle('cut-through:batch-prepare', ctCall((a) => cutThrough.prepareBatch(a)));
  ipcMain.handle('cut-through:batch-prepare-marked', ctCall((a) => cutThrough.prepareMarkedBatch(a)));
  ipcMain.handle('cut-through:batch-discard', ctCall(() => cutThrough.discardBatch()));
  ipcMain.handle('cut-through:batch-submit', ctCall(() => cutThrough.submitBatch()));
  ipcMain.handle('cut-through:batch-refresh', ctCall(() => cutThrough.refreshBatch()));
  ipcMain.handle('cut-through:batch-cancel', ctCall(() => cutThrough.cancelBatch()));
  ipcMain.handle('cut-through:batch-collect', ctCall((a) => cutThrough.collectBatch({ retry: Boolean(a.retry) })));
  ipcMain.handle('cut-through:open-file', async (_e, p) => {
    if (typeof p !== 'string' || !p) return { ok: false, error: 'No report file' };
    if (!fs.existsSync(p)) return { ok: false, error: `Not found: ${p}` };
    const err = await shell.openPath(p);   // '' on success
    return err ? { ok: false, error: err } : { ok: true };
  });

  // --- Camera card ingest IPC ---
  function cardRunSummaryText(snap) {
    const cards = snap.cards || [];
    const failed = cards.reduce((n, c) => n + (c.report?.failed || 0), 0);
    const safe = cards.filter(c => c.report?.safeToFormat).length;
    if (snap.state === 'canceled') return 'Canceled.';
    if (failed) return `${failed} file${failed !== 1 ? 's' : ''} failed.`;
    return `${safe} of ${cards.length} card${cards.length !== 1 ? 's' : ''} safe to format.`;
  }
  // The engine (workers/card_ingest.js) polls for mounted cards and pushes the
  // list on 'card-ingest:cards'; a running ingest pushes 'card-ingest:update'.
  cardIngest = createCardIngest({
    broadcast: (channel, payload) => BrowserWindow.getAllWindows().forEach(w => w.webContents.send(channel, payload)),
    jobsDb,
    utilityProcess,
    nativeImage,
    ffmpegPath,
    log: (line) => {
      console.log(line);
      BrowserWindow.getAllWindows().forEach(w => w.webContents.send('helper-message', line));
    },
    // The renderer opens the overlay itself; this tells an editor working in
    // Resolve (EditPanel hidden in the tray) that a card was noticed.
    onCardsAdded: (added) => {
      if (!Notification.isSupported()) return;
      const n = new Notification({ title: 'Camera card detected', body: added.map(c => c.label).join(', ') });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    },
    // In-app toast covers a focused window; the OS notification covers an
    // editor working elsewhere (Resolve, or EditPanel hidden in the tray).
    onRunFinished: (snap) => {
      if (!snap || !Notification.isSupported()) return;
      if (win && win.isVisible() && win.isFocused()) return;
      const n = new Notification({ title: 'Card ingest finished', body: cardRunSummaryText(snap) });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    }
  });
  cardIngest.startWatching();
  const ciCall = (fn) => async (_e, arg) => {
    try { return { ok: true, data: await fn(arg) }; } catch (err) { return { ok: false, error: err.message || String(err) }; }
  };
  ipcMain.handle('card-ingest:list', ciCall(() => cardIngest.refresh()));
  ipcMain.handle('card-ingest:check', ciCall((targets) => cardIngest.check(targets || [])));
  ipcMain.handle('card-ingest:thumbnail', ciCall((arg) => cardIngest.thumbnail(arg)));
  ipcMain.handle('card-ingest:deep-scan', ciCall(async ({ cardRoots, pick } = {}) => {
    // The folder is remembered (preference cardIngestFootageRoot); `pick`
    // asks for a new one first.
    let footageRoot = controlPlane?.getPreferences().cardIngestFootageRoot || '';
    if (pick || !footageRoot) {
      const res = await dialog.showOpenDialog({ title: 'Folder to deep scan', properties: ['openDirectory'], defaultPath: footageRoot || undefined });
      if (res.canceled || !res.filePaths?.length) return { state: 'canceled' };
      footageRoot = res.filePaths[0];
      controlPlane?.setPreferences({ cardIngestFootageRoot: footageRoot });
    }
    return cardIngest.deepScan({ footageRoot, cardRoots: cardRoots || [] });
  }));
  ipcMain.handle('card-ingest:cancel-deep-scan', () => cardIngest.cancelDeepScan());
  ipcMain.handle('card-ingest:footage-root', () => ({ ok: true, data: controlPlane?.getPreferences().cardIngestFootageRoot || '' }));
  ipcMain.handle('card-ingest:start', async (_e, targets) => {
    try {
      const res = await cardIngest.startIngest(targets || []);
      if (res.ok && controlPlane) {
        const dest = (targets || []).map(t => t.dest).filter(Boolean).pop();
        if (dest) controlPlane.setPreferences({ cardIngestLastDest: dest });
      }
      return res;
    } catch (err) {
      return { ok: false, error: err.message || String(err) };
    }
  });
  ipcMain.handle('card-ingest:cancel', () => cardIngest.cancel());
  ipcMain.handle('card-ingest:pause', () => cardIngest.pause());
  ipcMain.handle('card-ingest:resume', () => cardIngest.resume());
  ipcMain.handle('card-ingest:snapshot', () => ({ ok: true, data: cardIngest.snapshot() }));
  ipcMain.handle('card-ingest:dismiss', () => cardIngest.dismiss());
  ipcMain.handle('card-ingest:last-dest', () => ({ ok: true, data: (controlPlane && controlPlane.getPreferences().cardIngestLastDest) || '' }));
  ipcMain.handle('card-ingest:open-folder', async (_e, p) => {
    if (typeof p !== 'string' || !p) return { ok: false, error: 'no path' };
    const err = await shell.openPath(p);
    return err ? { ok: false, error: err } : { ok: true };
  });

  // --- ATEM FTP IPC ---

  function atemRunSummaryText(snap) {
    if (snap.state === 'canceled') return 'Canceled.';
    if (snap.state === 'failed') return 'The ingest stopped before it finished.';
    const ok = snap.items.filter(i => i.state === 'done' || i.state === 'skipped').length;
    const failed = snap.items.filter(i => i.state === 'error').length;
    return `${ok} of ${snap.items.length} file${snap.items.length !== 1 ? 's' : ''} ingested.` + (failed ? ` ${failed} failed.` : '');
  }
  atemRun = createAtemIngestRun({
    broadcast: (channel, payload) => BrowserWindow.getAllWindows().forEach(w => w.webContents.send(channel, payload)),
    jobsDb,
    ingestSessions: atemIngestSessions,
    callResolve: (payload) => sendWorkerRequest(payload, WORKERS.resolve),
    log: (line) => {
      console.log(line);
      BrowserWindow.getAllWindows().forEach(w => w.webContents.send('helper-message', line));
    },
    // In-app toast covers a focused window; this covers an editor working elsewhere.
    onRunFinished: (snap) => {
      if (!snap || !Notification.isSupported()) return;
      if (win && win.isVisible() && win.isFocused()) return;
      const n = new Notification({ title: 'ATEM ingest finished', body: atemRunSummaryText(snap) });
      n.on('click', () => { if (win) { win.show(); win.focus(); } });
      n.show();
    }
  });

  ipcMain.handle('atem:list-sessions', async (_, host) => {
    const prefs = controlPlane ? controlPlane.getPreferences() : {};
    const ftpHost = host || prefs.atemFtpHost || '172.20.10.241';

    // Mirror ATEM logs to BOTH the launching terminal (console.log) and the
    // in-app SlideoutConsole (helper-message). basic-ftp's own `verbose` mode
    // writes directly to console.log and ignores function callbacks, so the
    // previous "I see FTP output in my terminal" behaviour you may remember
    // was that — not our stage logs. Mirroring both keeps the user covered
    // regardless of which window they're watching.
    function atemLog(msg) {
      const line = `[ATEM] ${msg}`;
      console.log(line);
      BrowserWindow.getAllWindows().forEach(w => w.webContents.send('helper-message', line));
    }

    atemLog(`Connecting to ${ftpHost}:21 (anonymous)…`);
    const result = await atemListSessions(ftpHost, 21, atemLog);
    if (result.ok) {
      atemLog(`FTP OK — ${result.data?.length ?? 0} session(s) found`);
    } else {
      atemLog(`FTP error: ${result.error || 'unknown'}`);
    }
    return result;
  });

  // The run (progress + the follow-up Resolve import) lives in main, so the
  // overlay can close mid-ingest and reopen onto it (workers/atem_ingest_run.js).
  ipcMain.handle('atem:start-ingest', (_, { host, sessions, destination, importOpts } = {}) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    return atemRun.start({ host, sessions, destination, importOpts });
  });

  ipcMain.handle('atem:cancel-ingest', () => atemRun.cancel());
  ipcMain.handle('atem:pause', () => atemRun.pause());
  ipcMain.handle('atem:resume', () => atemRun.resume());
  ipcMain.handle('atem:snapshot', () => ({ ok: true, data: atemRun.snapshot() }));
  ipcMain.handle('atem:dismiss', () => atemRun.dismiss());
  ipcMain.handle('atem:set-import', (_, opts) => atemRun.setImport(opts || {}));
  ipcMain.handle('atem:run-import', () => atemRun.runImport());

  ipcMain.handle('atem:ingest-logs', async (_, limit = 30) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return { ok: true, data: jobsDb.listAtemLogs(limit) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // ── Ingest history (Prep page) ──────────────────────────────
  ipcMain.handle('ingest:history', async (_, limit = 300) => {
    if (!jobsDb) return { ok: false, error: 'DB not available' };
    try {
      return { ok: true, data: jobsDb.listIngestHistory(limit) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
  ipcMain.handle('ingest:show', async (_, p) => {
    if (typeof p !== 'string' || !p) return { ok: false, error: 'no path' };
    try {
      const st = fs.statSync(p);
      if (st.isDirectory()) {
        const err = await shell.openPath(p);
        return err ? { ok: false, error: err } : { ok: true };
      }
      shell.showItemInFolder(p);
      return { ok: true };
    } catch (_) {
      return { ok: false, error: 'Not found — it may have been moved or the drive is not connected.' };
    }
  });

  // ── Export / render ─────────────────────────────────────────
  // Queue the render (lp_base_export), optionally start it, and hand it to the
  // main-process tracker so it runs in the background and reports progress to
  // the Jobs panel — independent of whether the picker overlay stays open.
  ipcMain.handle('export:start', async (_e, opts = {}) => {
    const { targetDir, presetName, exportBin, exportVideo, exportAudio, customName, bitrateKbps, startRender = true, projectId, projectName } = opts;
    // Hold off orphan reconciliation for the whole dispatch — from the first
    // AddRenderJob inside lp_base_export through startExportTracking writing the
    // batch's export_runs row. Otherwise a reconcile tick mid-dispatch would
    // discover the still-being-queued JobIds as orphans (see exportQueueInFlight).
    exportQueueInFlight++;
    try {
      const payload = { cmd: 'lp_base_export' };
      if (presetName) payload.preset_name = presetName;
      if (exportBin)  payload.export_bin_name = exportBin;
      if (targetDir)  payload.target_dir = targetDir;
      if (typeof exportVideo === 'boolean') payload.export_video = exportVideo;
      if (typeof exportAudio === 'boolean') payload.export_audio = exportAudio;
      if (customName && String(customName).trim()) payload.custom_name = String(customName).trim();
      if (Number.isFinite(bitrateKbps) && bitrateKbps > 0) payload.video_bitrate_kbps = Math.round(bitrateKbps);

      const res = await sendWorkerRequest(payload, WORKERS.resolve);
      const data = res?.data || {};
      if (data.result === false) {
        return { ok: true, empty: true, matched: data.matched || 0, failures: Array.isArray(data.failures) ? data.failures : [] };
      }

      // Phase 5c.1 (2026-06-02): lp_base_export now returns rich per-job dicts
      // including timeline_uid / start_timecode / fps / project_name captured at
      // SetCurrentTimeline. Legacy tuple shape [name, id] still tolerated for
      // any older Python helper that hasn't been redeployed alongside this main.
      const rawJobs = Array.isArray(data.jobs) ? data.jobs : [];
      const jobs = rawJobs.map(j => {
        if (Array.isArray(j)) {
          return { name: j[0], job_id: j[1] };
        }
        return {
          name: j?.name,
          job_id: j?.id,
          timelineUid: j?.timeline_uid || null,
          timelineStartTimecode: j?.start_timecode || null,
          timelineFps: typeof j?.fps === 'number' ? j.fps : null,
          resolveProjectName: j?.project_name || null,
        };
      }).filter(j => j.job_id != null);
      if (jobs.length === 0) return { ok: true, empty: true };
      markJobsOwned(jobs);

      // Bitrate is applied through a temporary preset copy (Resolve 21 rejects
      // VideoQuality); log per job whether that copy was used.
      if (bitrateKbps) {
        for (const j of rawJobs) {
          const b = Array.isArray(j) ? null : j?.bitrate;
          console.log(`[export] bitrate '${j?.name}': requested=${bitrateKbps}kbps applied=${b ? b.applied : 'n/a'}`);
        }
      }

      const exportId = `exp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const resolvedTargetDir = data.target_dir || targetDir;

      // Queue-only, OR auto-start while another export is already in flight:
      // persist as a queued batch without touching the active export. Each
      // batch's render jobs already carry their settings in Resolve's queue, so
      // the row just remembers its JobIds + upload target until a chain starts
      // it. This is what lets the editor stack up multiple independent batches.
      if (!startRender || isExportBusy()) {
        persistQueuedBatch({ exportId, jobs, targetDir: resolvedTargetDir, projectId, projectName });
        return { ok: true, exportId, jobs, started: false, queuedWhileBusy: Boolean(startRender) };
      }

      // Auto-start with nothing in flight: render this batch immediately.
      // Scope StartRendering to ONLY the IDs lp_base_export just added so any
      // pre-existing entries in the operator's Resolve render queue (completed,
      // aborted, manually queued) aren't re-rendered alongside.
      try {
        await startRenderJobs(jobs.map(j => j.job_id));
      } catch (startErr) {
        // Queued but Resolve wouldn't start it: keep the batch as queued so it
        // can be started from Jobs once the cause is fixed in Resolve.
        persistQueuedBatch({ exportId, jobs, targetDir: resolvedTargetDir, projectId, projectName });
        return { ok: true, exportId, jobs, started: false, startError: startErr?.message || String(startErr) };
      }
      startExportTracking({
        exportId,
        jobs,
        targetDir: resolvedTargetDir,
        projectId,
        projectName,
        started: true
      });
      return { ok: true, exportId, jobs, started: true };
    } catch (err) {
      const msg = err?.error?.message || err?.error || err?.message || String(err);
      return { ok: false, error: msg };
    } finally {
      // Always release the suppression, even on the empty/early-return and
      // error paths — never leave the reconciler permanently muted.
      exportQueueInFlight = Math.max(0, exportQueueInFlight - 1);
    }
  });

  ipcMain.handle('export:active', async () => ({ ok: true, data: exportSnapshot() }));

  ipcMain.handle('export:recent', async (_e, limit = 10) => {
    if (!jobsDb) return { ok: true, data: [] };
    try {
      // JobPanel is the transient monitor — filter out rows the user has
      // dismissed from it. ExportsPanel uses exports:list which has no such
      // filter (concrete record of every render touched).
      //
      // Orphans (`complete_unassigned`) are also excluded here: they read as
      // noise in the live pipeline and the editor manages them deliberately
      // from the Exports tab (the "Push to LPOS…" action). The lightweight
      // UnassignedExportsPill still nudges that there are some awaiting
      // assignment — that's driven by countUnassignedExports, not this list.
      // `dismissed_in_resolve` is excluded too as belt-and-suspenders for any
      // legacy rows; the reconciler no longer creates that state (it deletes
      // the row instead).
      //
      // Queued batches are pulled in a SEPARATE, uncapped query so a large
      // pending queue is never truncated by `limit`. Previously the single
      // capped query let recent terminal rows crowd queued batches out of the
      // newest-N window, hiding batches the editor still needed to start (the
      // "can only queue 8" bug). The `limit` now bounds only the recent
      // non-queued rows (terminal/in-flight); every queued batch always shows.
      const cap = Number(limit) || 10;
      const queued = jobsDb.listExportRuns({
        state: 'queued',
        hiddenFromJobpanel: false,
        limit: 1000
      });
      const recent = jobsDb.listExportRuns({
        limit: cap,
        hiddenFromJobpanel: false,
        excludeState: ['complete_unassigned', 'dismissed_in_resolve', 'queued']
      });
      // Merge and re-sort newest-first so the combined list keeps the same
      // ordering contract the renderer relies on (queued batches stay in their
      // queue order among themselves = pipeline/chain order).
      const merged = [...queued, ...recent].sort(
        (a, b) => (b.started_at || 0) - (a.started_at || 0)
      );
      return { ok: true, data: merged };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Begin rendering a queued export (when the auto-start toggle was off).
  ipcMain.handle('export:start-render', async () => {
    if (!activeExport) return { ok: false, error: 'No queued export to start' };
    if (activeExport.state !== 'queued') return { ok: false, error: `Export is already ${activeExport.state}` };
    try {
      // Same scoping as the auto-start path: only the IDs EditPanel queued,
      // never the whole Resolve render queue.
      await startRenderJobs(activeExport.jobs.map(j => j.job_id));
    } catch (err) {
      const msg = err?.error?.message || err?.error || err?.message || String(err);
      return { ok: false, error: msg };
    }
    activeExport.started = true;
    activeExport.state = 'rendering';
    for (const j of activeExport.jobs) { j.status = 'Ready'; }
    persistActiveExport();
    broadcastExport('export-progress', exportSnapshot());
    beginExportPolling();
    return { ok: true };
  });

  // Start a sequence of queued batches back-to-back. exportIds are run in the
  // given order: the first becomes the active render, the rest wait in runChain
  // and each starts when the prior one finalizes (finalizeExport → advanceChain).
  // Blocked while anything is already in flight (keep-it-simple: finish the
  // current run before starting another — appending mid-run is a later follow-up).
  ipcMain.handle('export:start-chain', async (_e, exportIds = []) => {
    if (isExportBusy()) return { ok: false, error: 'An export is already running — wait for it to finish.' };
    if (!jobsDb) return { ok: false, error: 'Export store unavailable' };
    const ids = (Array.isArray(exportIds) ? exportIds : []).filter(Boolean);
    if (ids.length === 0) return { ok: false, error: 'No batches selected' };

    // Keep only ids that are still genuinely queued, preserving caller order.
    const valid = ids.filter(id => {
      const row = jobsDb.getExportRun(id);
      return row && row.state === 'queued';
    });
    if (valid.length === 0) return { ok: false, error: 'Selected batches are no longer queued' };

    runChain = valid;     // first is shifted off and started by advanceChain
    advanceChain();
    return { ok: true, started: valid[0], count: valid.length };
  });

  ipcMain.handle('export:cancel', async () => {
    // For a rendering export stop_render halts Resolve; for a queued one it's a
    // harmless no-op and we just drop the tracked job. An explicit cancel also
    // abandons the rest of the chain — clear it BEFORE finalize so advanceChain
    // (called inside finalizeExport) sees nothing left to start.
    runChain = [];
    try { await sendWorkerRequest({ cmd: 'stop_render' }, WORKERS.resolve); } catch (_) { /* best effort */ }
    if (activeExport) finalizeExport('canceled');
    return { ok: true };
  });

  // Stop a Resolve-queued (orphan) render from the JobPanel. The chunky mirror
  // row gives orphans a Stop button just like editpanel-queued exports get;
  // this is what it calls. Same Resolve mechanism as export:cancel (the
  // project's StopRendering() is queue-wide, not per-JobId), but the in-memory
  // activeExport tracker isn't touched — the orphan lives in export_runs only,
  // and the reconcile tick will observe the status flip to Cancelled within
  // ~3s and write state='failed' with error='Resolve render cancelled' via
  // maybeUpdateOrphanProgress. Caveat: if both an editpanel-queued export and
  // an orphan are in flight, Resolve only renders one job at a time anyway,
  // so the user clicking Stop on whichever orphan row stops whichever JobId
  // Resolve currently has on the rollers — which is the natural thing to do.
  ipcMain.handle('exports:stop-rendering', async (_e, exportId) => {
    if (!exportId) return { ok: false, error: 'Missing exportId' };
    try { await sendWorkerRequest({ cmd: 'stop_render' }, WORKERS.resolve); } catch (_) { /* best effort */ }
    return { ok: true };
  });

  // "Delete" from JobPanel: hide the row from the JobPanel "Recent exports"
  // section WITHOUT removing it from the underlying DB or from the ExportsPanel
  // on /deliver. ExportsPanel is the concrete record of every render the editor
  // touched; JobPanel is a transient monitor. Keeping the row in DB also
  // preserves the JobId in collectTrackedJobIds so the orphan reconciler treats
  // it as known and skips re-creation — no more never-ending unassigned loop.
  ipcMain.handle('export:delete-run', async (_e, exportId) => {
    if (!exportId) return { ok: false, error: 'Missing exportId' };
    if (activeExport && activeExport.exportId === exportId) {
      return { ok: false, error: 'Use cancel to stop the active export' };
    }
    if (!jobsDb) return { ok: true };
    try {
      const row = jobsDb.getExportRun(exportId);
      if (!row) return { ok: true };
      jobsDb.setExportHiddenFromJobpanel(exportId, true);
      // Broadcast so JobPanel + ExportsPanel both refresh. ExportsPanel will
      // re-render with the row still present; JobPanel's export:recent query
      // now excludes it.
      broadcastExport('export-reconciled', { exportId, hiddenFromJobpanel: true });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Clear all from JobPanel. Hides every terminal export from JobPanel in one
  // motion. Same semantics as the per-row delete: rows stay in DB and remain
  // visible in ExportsPanel; only the JobPanel surface clears. Active export
  // is left untouched.
  ipcMain.handle('exports:clear-terminal', async () => {
    if (!jobsDb) return { ok: true, data: { hidden: 0 } };
    try {
      const TERMINAL = [
        'completed', 'delivered', 'complete_unassigned', 'partial',
        'failed', 'canceled', 'interrupted', 'dismissed_in_resolve'
      ];
      const rows = jobsDb.listExportRuns({
        state: TERMINAL,
        hiddenFromJobpanel: false,
        limit: 5000
      });
      let hidden = 0;
      for (const r of rows) {
        if (activeExport && activeExport.exportId === r.export_id) continue;
        jobsDb.setExportHiddenFromJobpanel(r.export_id, true);
        hidden += 1;
      }
      broadcastExport('export-reconciled', { cleared: true, hidden });
      return { ok: true, data: { hidden } };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // ── Phase 3.5: Exports history page + orphan assignment ─────
  // Renderer-facing surface for the Delivery → Exports section. Sourced
  // from export_runs (history), countUnassignedExports (pill), and the
  // existing chunked-uploader (push-to-LPOS for orphans).

  ipcMain.handle('exports:list', async (_e, filter = {}) => {
    if (!jobsDb) return { ok: true, data: [] };
    try {
      // ExportsPanel is the concrete record — show every render the editor
      // touched, regardless of whether it's been dismissed from JobPanel.
      //
      // Phase 3.5.3 (2026-06-08): `user_dismissed` rows are tombstones from
      // the multi-select delete action — they live in the table only so
      // their JobId stays in `collectTrackedJobIds` (preventing reconciler
      // re-discovery), and they get pruned by the reconciler once Resolve's
      // queue drops their JobId. They should never appear in any Exports UI
      // filter, so the exclusion sits at the top-level opts and cascades to
      // every switch branch (including the post-filter `delivered` case).
      const opts = {
        limit: Number(filter?.limit) || 500,
        excludeState: 'user_dismissed'
      };
      switch (filter?.kind) {
        case 'unassigned':
          opts.state = 'complete_unassigned';
          break;
        case 'failed':
          // Failed exports + Resolve-vanished orphans + interrupted prior-session
          // exports all land here — they're the actionable retries-or-investigate
          // bucket on the Exports page.
          opts.state = ['failed', 'dismissed_in_resolve', 'interrupted'];
          break;
        case 'active':
          opts.state = ['rendering', 'queued', 'uploading'];
          break;
        case 'by_project':
          // projectId === null filters orphans (IS NULL); a string filters that
          // exact LPOS project.
          opts.projectId = filter.projectId ?? null;
          break;
        case 'delivered': {
          // "Delivered" isn't a single state — it covers any row whose LPOS
          // half is recorded (editpanel-queued 'completed' + lpos_delivery set,
          // or orphan path 'delivered'). Easier to post-filter; pass the
          // user_dismissed exclusion through so this branch stays consistent
          // with the others.
          const all = jobsDb.listExportRuns({ limit: 500, excludeState: 'user_dismissed' });
          return {
            ok: true,
            data: all.filter(r => r.lpos_delivery !== null || r.state === 'delivered')
          };
        }
        default:
          break;
      }
      return { ok: true, data: jobsDb.listExportRuns(opts) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('exports:get', async (_e, exportId) => {
    if (!jobsDb)   return { ok: false, error: 'jobs db not ready' };
    if (!exportId) return { ok: false, error: 'exportId required' };
    try {
      const row = jobsDb.getExportRun(exportId);
      return { ok: true, data: row };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Reveal the export's output file in the OS file browser. Accepts either a
  // direct filePath (preferred — selects the file in its containing folder via
  // showItemInFolder) or a dirPath fallback (openPath to the directory).
  ipcMain.handle('exports:open-folder', async (_e, payload = {}) => {
    const { filePath, dirPath } = payload || {};
    try {
      if (filePath) {
        shell.showItemInFolder(filePath);
        return { ok: true };
      }
      if (dirPath) {
        const err = await shell.openPath(dirPath);
        if (err) return { ok: false, error: err };
        return { ok: true };
      }
      return { ok: false, error: 'No path provided' };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Push an orphan (state='complete_unassigned', project_id IS NULL) into the
  // chosen LPOS project. Reuses the existing chunked uploader and the same
  // upload→registration pipeline that editpanel-queued exports use.
  // Returns immediately after the state transition; the upload itself runs in
  // the background and reports through 'export-reconciled' events (state =
  // 'uploading' → 'delivered'/'partial'/'failed').
  ipcMain.handle('exports:push-to-lpos', async (_e, payload = {}) => {
    if (!jobsDb) return { ok: false, error: 'jobs db not ready' };
    if (!lposClient || !lposClient.isConfigured()) {
      return { ok: false, error: 'LPOS not signed in' };
    }
    const { exportId, projectId, projectName } = payload || {};
    if (!exportId || !projectId) {
      return { ok: false, error: 'exportId and projectId required' };
    }

    let row;
    try { row = jobsDb.getExportRun(exportId); }
    catch (err) { return { ok: false, error: err.message }; }

    if (!row) return { ok: false, error: 'export not found' };
    if (row.state !== 'complete_unassigned') {
      return { ok: false, error: `cannot push from state '${row.state}'` };
    }

    const outputs = Array.isArray(row.output_paths) ? row.output_paths : [];
    if (outputs.length === 0) {
      return { ok: false, error: 'no output files recorded for this export' };
    }

    // Claim the row before doing any network work so the UI flips immediately.
    // Also un-hide the row from JobPanel: pushing-to-LPOS is fresh activity
    // and the editor will want to monitor the upload in real time, even if
    // they previously dismissed the orphan from the transient JobPanel.
    try {
      jobsDb.assignExportProject(exportId, projectId, projectName);
      jobsDb.setExportState(exportId, 'uploading');
      jobsDb.setExportHiddenFromJobpanel(exportId, false);
      broadcastExport('export-reconciled', {
        exportId,
        state: 'uploading',
        project_id: projectId,
        project_name: projectName,
        hiddenFromJobpanel: false
      });
    } catch (err) {
      return { ok: false, error: err.message };
    }

    // Phase 5c.11 (2026-06-08): build renderMeta from the orphan's stored
    // tether so the upload writes an editorial_links row on LPOS — same shape
    // the active-export path (line ~1163) uses. The reconcile tick captured
    // timelineUid + startTimecode + fps at discovery time; if any field is
    // missing (timeline name was ambiguous, Resolve project had since closed,
    // pre-5c.11 orphan row from an older build, etc.) we omit renderMeta and
    // the asset uploads untethered — matching pre-5c.11 behavior. Per-file
    // resolution: in practice all jobs in one orphan export_run share a
    // timeline (Resolve renders one timeline per queue submission), so we
    // build renderMeta once from the first job and reuse it.
    const firstJob = Array.isArray(row.jobs) ? row.jobs[0] : null;
    let renderMeta = null;
    if (
      firstJob
      && firstJob.timelineUid
      && firstJob.timelineStartTimecode
      && typeof firstJob.timelineFps === 'number'
      && firstJob.resolveProjectName
    ) {
      renderMeta = {
        timelineUid:           firstJob.timelineUid,
        timelineName:          firstJob.TimelineName || '',
        timelineStartTimecode: firstJob.timelineStartTimecode,
        timelineFps:           firstJob.timelineFps,
        resolveProjectName:    firstJob.resolveProjectName,
        renderedAt:            new Date().toISOString(),
        renderedFromMachine:   os.hostname() || null
      };
    }

    // Fire-and-forget the actual upload — the renderer doesn't wait on it.
    // Progress visibility is intentionally coarse for this MVP (start/end only
    // via export-reconciled events). Per-file streaming progress would tie
    // into the same broadcastExport channel if the UI needs it later.
    (async () => {
      const fileIds = [];
      let anyFailed = false;
      let anyLanded = false;
      let lastError = null;
      for (const filePath of outputs) {
        try {
          const res = await lposClient.pushFileToProject(projectId, filePath, {
            fileName: path.basename(filePath),
            renderMeta,
            onRetry: ({ phase, attempt, waitMs, error }) => {
              console.log(`[exports] push ${exportId}: ${phase} retry #${attempt} in ${waitMs}ms — ${error}`);
            }
          });
          // Success is "the call returned", NOT "we got an assetId back". A
          // retried finalize that finds the session already complete resolves
          // to { asset: null, alreadyFinalized: true } — the file IS in LPOS,
          // and counting that as a failure would strand a delivered export (or
          // worse, invite a duplicate re-push).
          anyLanded = true;
          const assetId = res?.asset?.assetId;
          if (assetId) fileIds.push(assetId);
        } catch (err) {
          anyFailed = true;
          lastError = err?.data?.error || err?.message || String(err);
        }
      }

      try {
        if (fileIds.length > 0) {
          jobsDb.setExportLposDelivery(exportId, {
            project_id:   projectId,
            project_name: projectName,
            file_ids:     fileIds,
            uploaded_at:  Date.now()
          });
        }
        // Final state: 'delivered' on a clean run; 'partial' if some files
        // landed and others failed; and — when NOTHING landed — back to
        // 'complete_unassigned' rather than 'failed'.
        //
        // That last case is the important one. Claiming the row flipped it out
        // of 'complete_unassigned', and exports:push-to-lpos gates on exactly
        // that state, so a terminal 'failed' here would permanently burn the
        // row's only route into LPOS: an LPOS restart during the push and the
        // editor is re-rendering a file that is sitting on disk, finished. A
        // push that uploaded nothing is a no-op, so the honest terminal state
        // is the one the row started in — retry becomes clicking Push again.
        // The project binding is cleared with it, keeping the invariant that a
        // 'complete_unassigned' row has no LPOS project attached.
        let finalState;
        if (!anyFailed) {
          finalState = 'delivered';
        } else if (anyLanded) {
          finalState = 'partial';
        } else {
          finalState = 'complete_unassigned';
          try { jobsDb.assignExportProject(exportId, null, null); } catch (_) { /* non-fatal */ }
        }

        // finished_at stays put on a revert — the row is going back to
        // "awaiting project", which is not a finish — and the error is recorded
        // either way so the Exports row can say why the push didn't take.
        const extra = { error: lastError };
        if (finalState !== 'complete_unassigned') extra.finishedAt = Date.now();
        jobsDb.setExportState(exportId, finalState, extra);

        broadcastExport('export-reconciled', {
          exportId,
          state: finalState,
          fileIds,
          error: lastError,
          ...(finalState === 'complete_unassigned' ? { project_id: null, project_name: null } : {})
        });
      } catch (_) { /* non-fatal */ }
    })();

    return { ok: true };
  });

  // Phase 3.5.1 (2026-06-08): "delete" a batch of terminal export_runs rows
  // from the Exports page's multi-select action bar. Distinct from
  // 'export:delete-run' (JobPanel-side soft-hide).
  //
  // **Phase 3.5.3 (2026-06-08) correction:** my 3.5.1 implementation hard-
  // DELETED rows. That re-introduced the exact bug 3.5.1 was trying to fix:
  // the reconciler's `collectTrackedJobIds` reads `jobs_json` to learn which
  // Resolve JobIds are already accounted for; once the row was gone, the
  // JobId fell out of the tracked set, and the very next 3s tick re-
  // discovered the same Resolve render job and re-inserted it as a fresh
  // orphan. Soft-hide (`hidden_from_jobpanel`) has the same flaw — the
  // collectTrackedJobIds reads ALL rows regardless of hidden_from_jobpanel,
  // BUT collectTrackedJobIds also explicitly skips `dismissed_in_resolve`
  // rows, and a 3.5.1-era hard-delete on a complete_unassigned row removed
  // it entirely from the tracked-set. Either way, ghosts.
  //
  // The fix is "soft-tombstone": transition the row to a new terminal state
  // `user_dismissed` (and hide it from JobPanel). The row stays in
  // export_runs so its JobId stays in trackedJobIds → reconciler treats the
  // Resolve render job as known → no re-discovery. The Exports UI defaults
  // to excluding `user_dismissed` rows (see `exports:list` opts), so from
  // the editor's POV the rows vanish on the next refresh, same UX as a
  // hard delete. The reconciler's Phase 3 pass (added in the same commit)
  // opportunistically hard-deletes user_dismissed rows once their JobId is
  // no longer in Resolve's queue (debounced over RECONCILE_DISMISS_THRESHOLD
  // ticks, mirroring the existing dismissed_in_resolve transition), so the
  // table doesn't grow unboundedly.
  //
  // Skipped (returned in `skipped`):
  //   - The active export row (use cancel, not delete, for in-flight work).
  //   - Any non-terminal row (rendering/uploading/queued) — defensive guard;
  //     the renderer shouldn't offer these as selectable, but races happen.
  //
  // Missing exportIds are silently skipped (idempotent — a re-fire after a
  // partial failure shouldn't error on already-gone rows).
  ipcMain.handle('exports:hard-delete-batch', async (_e, payload = {}) => {
    if (!jobsDb) return { ok: false, error: 'jobs db not ready' };
    const ids = Array.isArray(payload?.exportIds) ? payload.exportIds.filter(Boolean) : [];
    if (ids.length === 0) {
      return { ok: false, error: 'exportIds required (non-empty array)' };
    }

    const TERMINAL = new Set([
      'completed', 'delivered', 'complete_unassigned', 'partial',
      'failed', 'canceled', 'interrupted', 'dismissed_in_resolve'
    ]);

    const deleted = [];
    const skipped = []; // [{ exportId, reason }]
    for (const exportId of ids) {
      if (activeExport && activeExport.exportId === exportId) {
        skipped.push({ exportId, reason: 'active' });
        continue;
      }
      let row;
      try { row = jobsDb.getExportRun(exportId); }
      catch (_) { row = null; }
      if (!row) {
        // Already gone — treat as success for batch purposes (idempotent).
        deleted.push(exportId);
        continue;
      }
      if (!TERMINAL.has(row.state)) {
        skipped.push({ exportId, reason: `non-terminal state '${row.state}'` });
        continue;
      }
      try {
        // Tombstone: state transition + hide from JobPanel. The JobId stays
        // in trackedJobIds so the reconciler won't re-discover it.
        jobsDb.setExportState(exportId, 'user_dismissed', { finishedAt: Date.now() });
        jobsDb.setExportHiddenFromJobpanel(exportId, true);
        deleted.push(exportId);
      } catch (err) {
        skipped.push({ exportId, reason: err.message || String(err) });
      }
    }

    // Single broadcast — renderer's onReconciled handler refreshes the list.
    // The Exports UI's list filter excludes user_dismissed, so from the
    // editor's POV the rows vanish; JobPanel ignores them because
    // hidden_from_jobpanel=true. Payload key kept as `deletedExportIds` for
    // backwards compatibility with any future optimistic-removal renderers.
    broadcastExport('export-reconciled', {
      deletedExportIds: deleted,
      hardDeleted: deleted.length
    });

    return { ok: true, data: { deleted: deleted.length, skipped } };
  });

  // Count of orphans awaiting assignment. Drives the Jobs-tab pill (Batch 7)
  // and is read by 'exports:pill-state' to decide whether to show it.
  ipcMain.handle('exports:unassigned-count', async () => {
    if (!jobsDb) return { ok: true, data: 0 };
    try {
      return { ok: true, data: jobsDb.countUnassignedExports() };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // Pill state: editor can ✕ the pill. We remember the count at dismissal in
  // preferences.json; the pill re-appears once new orphans push the live
  // count above the dismissed-at count. So dismissing doesn't permanently
  // silence the pill — fresh activity always wakes it.
  ipcMain.handle('exports:dismiss-pill', async () => {
    if (!jobsDb || !controlPlane) return { ok: false, error: 'not ready' };
    try {
      const dismissedCount = jobsDb.countUnassignedExports();
      controlPlane.setPreferences({ exports_pill_dismissed_count: dismissedCount });
      return { ok: true, data: { dismissedCount } };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  ipcMain.handle('exports:pill-state', async () => {
    if (!jobsDb) return { ok: true, data: { count: 0, dismissedCount: 0, show: false } };
    try {
      const prefs = controlPlane ? controlPlane.getPreferences() : {};
      const count = jobsDb.countUnassignedExports();
      const dismissedCount = Number(prefs?.exports_pill_dismissed_count || 0);
      return { ok: true, data: { count, dismissedCount, show: count > dismissedCount } };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });

  // B2 Media Manager IPC removed 2026-05-27 — cold-storage management is now
  // LPOS-side (see lpos-dashboard /settings/storage). EditPanel no longer
  // ships an S3 SDK or holds B2 credentials.

  createTray();
  createWindow();

  // Boot-time anchor restoration. Read the persisted width first (so the next
  // anchor lands at the user's last manual size), then re-apply anchor mode if
  // that's how they left it. Done after createWindow() so win exists; done
  // here rather than inside createWindow() so it can see the live controlPlane.
  try {
    const prefs = controlPlane.getPreferences();
    if (Number.isFinite(Number(prefs?.window_anchored_width))) {
      anchoredWidthOverride = Number(prefs.window_anchored_width);
    }
    if (prefs?.window_anchored) {
      enableAnchor();
    }
  } catch (_err) { /* boot-time anchor restore is best-effort */ }

  app.on('activate', () => {
    if (win) {
      win.show();
      win.focus();
    } else {
      createWindow();
    }
  });
});

app.on('window-all-closed', () => {
  // Keep the main process alive in the background.
  // Workers, job engine, and background tasks continue running.
  // User can reopen the window from the tray icon.
});

app.on('before-quit', () => {
  isQuitting = true;
  try { globalShortcut.unregisterAll(); } catch (_) {}
  if (healthTimer) { clearInterval(healthTimer); healthTimer = null; }
  if (cutThrough) cutThrough.cancelAll();   // don't leave a GPU transcription running
  if (lposHeartbeatTimer) { clearInterval(lposHeartbeatTimer); lposHeartbeatTimer = null; }
  if (projectStatusTimer) { clearInterval(projectStatusTimer); projectStatusTimer = null; }
  stopReconcileLoop();
  lposClient = null;
  if (cardIngest) { cardIngest.stopWatching(); cardIngest.cancel(); }
  if (atemRun) atemRun.cancel();
  if (jobsDb) { jobsDb.close(); jobsDb = null; }
  if (controlPlane) { controlPlane.dispose(); controlPlane = null; }
  Object.values(workers).forEach(stopWorker);
  if (tray) { tray.destroy(); tray = null; }
});
