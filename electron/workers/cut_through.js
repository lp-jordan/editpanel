'use strict';
/**
 * Cut-through (beta) — main-process orchestration for the Cut-through page.
 *
 * Runs the cut-through pipeline (editpanel/cut_through/) from one place on LP1:
 *
 *   setup       transcription pack          checkSetup / installPack / testPack (this machine's GPU + pack)
 *   prep        prepare_multicam.py         Resolve worker (ct_run_step)
 *   transcribe  transcribe.py <LABEL>       child process (the pack's Python, else C:\wxbench venv; GPU)
 *   plan        Claude (editor_briefs/) + place_cuts.py (app Python) — 2+ mic angles =
 *               conversation, else one speaker
 *   build       build_rough_cut.py          Resolve worker (ct_run_step), then round 2 (cut_through_round2.js):
 *               render the built cuts' audio → refine_check.py (pack Python) → place again with the safe
 *               fixes → round2_rebuild.py (rebuild, verify, remove the first build by ID); Settings can turn it off
 *   check       cut_through_check.js        marks what an editor would still fix (ct_read_timeline)
 *   compare     cut_through_compare.js      rough cut as it is now vs its plan (ct_read_timeline)
 *   slate read  cut_through_slate.js        J-codes off the slate angle (local OCR; Claude only if asked)
 *
 * Videos (2026-11-07): Plan can also work per video. findVideos splits the day into videos from
 * Prep's recordings + the LPOS slate's J-codes (cut_through_videos.js) → videos_<LABEL>.json; each
 * included video gets its own Claude edit and plan (<LABEL>__<id>_plan.json), live one after the
 * other or as one Message Batch (half price: review → submit → status / cancel → collect); Build
 * then makes one timeline per video, named by its J-code, from one import.
 *
 * Outputs: one folder per run, <files folder>\<Resolve project>\<label>\ (default
 * Documents\Cut-through): day_, words_, levels_, transcript_, claude_edit_, the plan, reports.
 * Client words/media names never leave this machine. Runs from before 1.2.94 left their files on
 * the Desktop (plan in cut_through/plans); they move into the run folder when the label is opened.
 *
 * State lives here (not in the renderer) so a run keeps going and keeps its
 * status when the page is closed. Every change is pushed to the renderer on
 * 'cut-through:update'. Pure helpers are exported for scripts/test-cut-through.js.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, execFile } = require('child_process');
const { randomUUID } = require('crypto');
const claude = require('./cut_through_claude');
const estimateLib = require('./cut_through_estimate');
const motion = require('./cut_through_motion');
const angleRulesLib = require('../shared/angle_rules');
const videosLib = require('./cut_through_videos');
const narrationLib = require('./cut_through_narration');
const slateLib = require('./cut_through_slate');
const { createQueue } = require('./cut_through_queue');
const { createHeadless, scanFolder, checkAtem } = require('./cut_through_headless');
const { checkTimeline, planTimeline, TAG: CHECK_TAG } = require('./cut_through_check');
const compare = require('./cut_through_compare');
const scorer = require('./cut_through_score');
const round2 = require('./cut_through_round2');
const packLib = require('./transcription_pack');
const { STEP_KEYS, readJson, angleNo: angleNumber, totalFrames: dayFrames, tcClock, frameToTc } = require('./cut_through_util');

const DEFAULT_SEQ_BIN = 'MASTER / SEQUENCES';
const DEFAULT_WX_PYTHON = 'C:\\wxbench\\Scripts\\python.exe';
const MAC_WX_PYTHON = path.join(os.homedir(), 'wxbench', 'bin', 'python');
const MAX_LOG_LINES = 400;
const BATCH_POLL_MS = 60 * 1000;
const LIST_MULTICAMS_TIMEOUT_MS = 2 * 60 * 1000;
const BATCH_LIVE = ['in_progress', 'canceling'];
const BATCH_WATCH_MS = 5 * 60 * 1000;   // every queued batch, whichever label is open (1.2.158)
const BATCH_TIMES_HEADER = 'submitted_at,ended_at,minutes,project,multicam,label,videos,succeeded,errored,canceled,expired,model,batch_id';

// `  Camera 2 [######-------------------]  24%  5.4/22.6 min  41s`
const PROGRESS_RE = /^\s*(.*?)\s*\[([#-]+)\]\s+(\d+)%\s+([\d.]+)\/([\d.]+)\s*min(?:\s+(\d+)s)?/;

// `  reading 1/3 CAM1_01.mov  45%  812 MB` (transcribe.py while it reads the audio)
const READ_RE = /^\s*reading (\d+)\/(\d+) (.*?)\s+(\d+)%\s+([\d.]+) MB/;

function parseRead(line) {
  const m = READ_RE.exec(String(line || ''));
  if (!m) return null;
  return { file: Number(m[1]), files: Number(m[2]), name: m[3], pct: Math.min(100, Number(m[4])), mb: Number(m[5]) };
}

function parseProgress(line) {
  const m = PROGRESS_RE.exec(String(line || ''));
  if (!m) return null;
  return {
    angle: m[1],
    pct: Math.max(0, Math.min(100, Number(m[3]))),
    doneMin: Number(m[4]),
    totalMin: Number(m[5]),
    seconds: m[6] !== undefined ? Number(m[6]) : null
  };
}

/** A label is part of the run's file and folder names (day_<LABEL>.json …): keep it plain. */
function sanitizeLabel(raw) {
  return String(raw || '').trim().replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
}

/** Distinct mic angles in a day_<LABEL>.json → which planner runs. */
function micAngles(day) {
  const seen = [];
  for (const m of (day && Array.isArray(day.mics) ? day.mics : [])) {
    if (m && m.angle && !seen.includes(m.angle)) seen.push(m.angle);
  }
  return seen;
}

/** A narration day: Prep read an audio-only timeline (prepare_audio.py), not a multicam. */
function isNarration(day) {
  return Boolean(day && day.source === 'audio_timeline');
}

function planKind(day) {
  if (isNarration(day)) return 'narration';
  return micAngles(day).length >= 2 ? 'convo' : 'solo';
}

/**
 * A From/To entry → multicam frame. Accepts the multicam's timecode (HH:MM:SS:FF or HH:MM:SS),
 * or time from the start of the multicam (MM:SS, H:MM:SS, or plain minutes like 12.5) when it
 * isn't inside the multicam's timecode range. Empty → null. Throws on junk / out of range.
 */
function parseSection(text, day) {
  const t = String(text === undefined || text === null ? '' : text).trim();
  if (!t) return null;
  const total = dayFrames(day);
  const { fsec, nominal, first } = tcClock(day);
  const inside = (f) => f >= 0 && f <= total;
  if (/^\d+(\.\d+)?$/.test(t)) {                                   // minutes from the start
    const f = Math.round(Number(t) * 60 / fsec);
    if (inside(f)) return f;
    throw new Error(`${t} min is past the end of the multicam`);
  }
  const parts = t.split(/[:;.]/).map(Number);
  if (parts.length < 2 || parts.length > 4 || parts.some((x) => !Number.isFinite(x) || x < 0)) {
    throw new Error(`"${t}" isn't a time (use 01:12:30:00, 1:12:30 or 12:30)`);
  }
  if (parts.length >= 3) {                                           // timecode on the multicam's clock
    const [h, m, sec, ff = 0] = parts;
    const f = ((h * 60 + m) * 60 + sec) * nominal + ff - first;
    if (inside(f)) return f;
  }
  const [h, m, sec] = parts.length === 2 ? [0, ...parts] : parts.slice(0, 3);   // time from the start
  const f = Math.round(((h * 60 + m) * 60 + sec) / fsec);
  if (inside(f)) return f;
  throw new Error(`"${t}" is outside the multicam (${frameToTc(0, day)} – ${frameToTc(total, day)})`);
}

/** The scripts ship with EditPanel (extraResources → resources\\cut_through); dev runs use the checkout. */
function defaultPipelineDir({ isPackaged, appDir, resourcesDir }) {
  if (!isPackaged) return path.join(appDir, 'cut_through');
  return path.join(resourcesDir || process.resourcesPath || appDir, 'cut_through');
}

/** A folder saved before the rename (…\\editpanel\\spikes) → its cut_through sibling. */
function pipelineDirFrom(saved, fallback) {
  if (!saved) return fallback;
  const p = saved.includes('\\') ? path.win32 : path.posix;
  return /[\\/]spikes[\\/]?$/.test(saved) ? p.join(p.dirname(saved.replace(/[\\/]+$/, '')), 'cut_through') : saved;
}

function emptyStep() {
  return { status: 'pending', startedAt: null, finishedAt: null, earlier: false, error: null, log: [], report: [], reportFile: null, progress: null, traceId: null, data: null };
}

// What each angle of the multicam is (Jordan 2026-11-06): Claude is told the role and the habits
// measured from Jordan's edits for it; placement uses wide / close-up / inserts; `skip` is never used.
const ANGLE_ROLES = ['wide', 'closeup', 'slider', 'side', 'other', 'skip'];

/** The usual LeaderPass setup: Camera 1 wide, 2 close-up, 3 side, 4 slider; Slate never. */
function defaultAngleRoles(angles = []) {
  const out = {};
  for (const a of angles) {
    if (/slate/i.test(a)) out[a] = 'skip';
    else out[a] = { 1: 'wide', 2: 'closeup', 3: 'side', 4: 'slider' }[angleNumber(a)] || 'other';
  }
  if (angles.length && !Object.values(out).includes('wide')) {
    const first = [...angles].filter((a) => out[a] !== 'skip').sort((x, y) => angleNumber(x) - angleNumber(y))[0];
    if (first) out[first] = 'wide';
  }
  return out;
}

/** Roles → the placer's / Claude's terms: one wide, one close-up (punch-in), inserts, skipped.
 *  shows: what each slider films on a conversation ('everyone' or a person's mic angle, Jordan
 *  2026-11-20). A slider on everyone with no Wide angle IS the wide (used like the wide). */
function rolesOf(map = {}, angles = [], shows = {}) {
  const sorted = [...angles].sort((x, y) => angleNumber(x) - angleNumber(y));
  const by = (r) => sorted.filter((a) => map[a] === r);
  const movingWide = !by('wide').length ? by('slider').find((a) => shows[a] === 'everyone') : null;
  const wide = by('wide')[0] || movingWide || sorted.find((a) => map[a] !== 'skip') || null;
  const punch = by('closeup').find((a) => a !== wide) || null;
  const slider = by('slider').filter((a) => a !== wide);
  const sliderShows = {};
  for (const a of slider) if (shows[a] && (shows[a] === 'everyone' || angles.includes(shows[a]))) sliderShows[a] = shows[a];
  if (movingWide && wide === movingWide) sliderShows[wide] = 'everyone';
  return { wide, punch, slider, side: by('side'), other: [...by('other'), ...by('closeup').filter((a) => a !== punch), ...by('wide').filter((a) => a !== wide)],
    skip: by('skip'), sliderShows };
}

function mtime(p) {
  try { return fs.statSync(p).mtimeMs; } catch (_) { return null; }
}

/** Did a step write p? Its time stamp changed since `before` (taken just before the step), or it's
 *  newer than the start. The stamp comes from the file's disk (the NAS's clock), so a run machine
 *  whose clock runs a few seconds fast (LP1, 2026-12-03: ~2.3 s) can't fail a file it just wrote. */
function stampOf(p) { return { p, m: mtime(p) }; }
function wroteSince(p, before, started) {
  const m = mtime(p);
  return m != null && ((before && before.p === p && m !== before.m) || m >= started - 2000);
}

function readLines(p) {
  try { return fs.readFileSync(p, 'utf8').split(/\r?\n/).filter((l, i, a) => l || i < a.length - 1); } catch (_) { return null; }
}

function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  if (process.platform === 'win32') {
    execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }, () => {});
  } else {
    try { proc.kill('SIGTERM'); } catch (_) {}
  }
}

function createCutThrough(opts) {
  const {
    sendWorkerRequest,             // (payload, worker) => Promise<{data}>
    broadcast,                     // (channel, payload) => void
    getPrefs = () => ({}),
    setPrefs = () => {},
    pythonCmd = 'python3',         // the app's own Python (place_cuts.py is stdlib only)
    ffmpegPath = '',               // bundled ffmpeg: transcribe.py's decode fallback
    claudeClient = null,           // tests: a stand-in for the Anthropic client
    getLpos = () => null,          // the LPOS client (slate notes, projects); main replaces it on reconnect
    isPackaged = false,
    appDir = path.join(__dirname, '..', '..'),
    resourcesDir = null,           // packaged: process.resourcesPath (the bundled cut_through\)
    markRenderJobsOwned = () => {},   // main: render jobs EditPanel queued itself (never adopted as orphan exports)
    packRoot = packLib.defaultInstallRoot(),   // where the transcription pack is installed
    getPack = () => packLib.installedPack(packRoot),
    desktopDir = path.join(os.homedir(), 'Desktop'),  // where runs before 1.2.94 left their files
    filesDir = path.join(os.homedir(), 'Documents', 'Cut-through'),  // default home of run files
    onQueueEnded = null,           // ({ project, total, ready, failed }) => void: the multicam queue reached the end
    ingestState = () => null,      // () => card ingest's state ('running' | 'done' | 'canceled' | null)
    onHeadlessEnded = null,
    onBuildAllEnded = null,        // ({ built, failed, skipped }) => void: Build all reached the end        // ({ total, ready, failed }) => void: the overnight runs reached the end
    onBatchEnded = null,           // ({ label, videos, minutes, counts, … }) => void: a queued batch has ended; also turns on the queue watch
    onShootDone = null,            // ({ label, status, estimate, error, more }) => void: one background shoot is planned / needs an OK / stopped
    background = null,             // the background run's own copy of this engine: { emit, watchQueue, gpus } of the page's one
    onStepFinished = null          // ({ step, status, label, multicam, project, error, videos }) => void: a step ended (LPOS /editing)
  } = opts;
  let buildAll = null;               // Build all (step 7): { total, done, current, results, skipped } while running

  const s = {
    multicams: [],
    audioTimelines: [],             // timelines with sound and no picture (narration / audiobook)
    source: 'multicam',             // what s.mc names: 'multicam', 'timeline' (an audio timeline) or 'folder' (headless: a shoot folder's path)
    manuscript: null,               // narration: { file, chapters, words } of the loaded manuscript
    multicamsError: null,
    multicamsLoading: false,
    project: null,
    mc: null,
    label: '',
    day: null,                      // parsed day_<LABEL>.json
    planKind: null,
    marks: null,                    // the In/Out read from the multicam in Resolve (Plan's toggle)
    planExists: false,
    videos: null,                   // videos_<LABEL>.json: the day's videos, their plans, the batch
    lposProjects: [],
    lposError: null,
    lposLoading: false,
    busy: null,                     // step key currently running
    sending: false,                 // a batch is being sent to Anthropic (Submit can't go twice)
    steps: Object.fromEntries(STEP_KEYS.map((k) => [k, emptyStep()])),
    // this machine's readiness (Setup card): filled by checkSetup / installPack
    setup: { checking: false, checkedAt: null, gpus: null, available: null, availableError: null, installing: null, test: null }
  };
  let child = null;                 // transcribe / plan child process
  let queue = null;                 // the multicam queue (cut_through_queue.js), made below
  let headless = null;              // the overnight runs (cut_through_headless.js), made below
  let bg = null;                    // the background run's engine: its own shoot, steps and child process, so Build and the page go on beside it
  let canceled = false;
  let claudeAbort = null;           // the Claude call in flight (Plan, Ask Claude): Cancel aborts it
  /** This shoot (or `label`) is still the background run's: its files are being written there. */
  function inRun(label = s.label) {
    return Boolean(!background && label && headless && headless.holds(label, s.project));
  }
  /** A fresh abort signal for the next Claude call. */
  function claudeSignal() {
    claudeAbort = new AbortController();
    emit();                                         // the page's Cancel turns on
    return claudeAbort.signal;
  }

  // The page state (snapshot) is rebuilt up to ~8×/s while a step runs, and much of it is file
  // checks — on the NAS, on the main process. They're kept for a few seconds and forgotten whenever
  // this engine writes or a step ends, so the page stays current without hammering the disk.
  const diskMemo = new Map();
  function memo(key, ttlMs, fn) {
    const hit = diskMemo.get(key);
    const now = Date.now();
    if (hit && now - hit.at < ttlMs) return hit.v;
    const v = fn();
    diskMemo.set(key, { at: now, v });
    return v;
  }
  function forgetDisk() { diskMemo.clear(); }
  const existsQuick = (p) => memo(`e:${p}`, 5000, () => fs.existsSync(p));
  const packQuick = () => memo('pack', 5000, () => getPack());

  function settings() {
    const p = (getPrefs() || {}).cutThrough || {};
    const runFolder = (s.project && (p.runFolders || {})[s.project]) || null;
    const bundled = defaultPipelineDir({ isPackaged, appDir, resourcesDir });
    const saved = pipelineDirFrom(p.pipelineDir || p.spikesDir, '');
    // a saved folder (e.g. LP1's git checkout) only while it really holds the scripts
    const pipelineDir = saved && existsQuick(path.join(saved, 'prepare_multicam.py')) ? saved : bundled;
    const pack = packQuick();
    // a saved Python only while it exists; else the installed pack; else LP1's old venv
    const wxPython = (p.wxPython && existsQuick(p.wxPython) ? p.wxPython : null) || (pack && pack.python)
      || (process.platform === 'win32' ? DEFAULT_WX_PYTHON
        // a Mac: the ~/wxbench venv (faster-whisper + WhisperX, CPU) when it's there, else python3
        : existsQuick(MAC_WX_PYTHON) ? MAC_WX_PYTHON : 'python3');
    return {
      pipelineDir,
      scriptsFound: existsQuick(path.join(pipelineDir, 'prepare_multicam.py')),
      wxPython,
      wxPythonFound: process.platform !== 'win32' || existsQuick(wxPython),
      pack: pack ? { version: pack.version, python: pack.python } : null,
      packFolder: p.packFolder || packLib.DEFAULT_PACK_FOLDER,
      seqBin: p.seqBin === undefined ? DEFAULT_SEQ_BIN : p.seqBin,
      claudeModel: p.claudeModel || claude.DEFAULT_MODEL,
      claudeEffort: p.claudeEffort || 'high',
      energyHints: p.energyHints !== false,      // pace / loudness hints in Claude's transcript (on trial 2026-11-10)
      sliderMotion: p.sliderMotion !== false,    // slider shots only while the slider moves (on trial 2026-11-10)
      round2: p.round2 !== false,                // Build → listen to the built cuts, fix, rebuild (2026-12-02)
      // this Resolve project's data folder (chosen on the page, no default: see needRunFolder);
      // until it's chosen, earlier runs are still read from the old shared location
      runFolder,
      runFolderFound: Boolean(runFolder && existsQuick(runFolder)),   // saved but its drive not connected: the page offers Choose again
      filesDir: runFolder || p.filesDir || filesDir,
      // the key itself never goes to the renderer
      claudeKey: claudeKey() ? (p.anthropicKey ? `saved …${p.anthropicKey.slice(-4)}` : 'from ANTHROPIC_API_KEY') : null,
      lposProject: (s.project && (p.lposProjects || {})[s.project]) || null
    };
  }

  /** Claude API key: the one saved on this machine (page settings), else ANTHROPIC_API_KEY. */
  function claudeKey() {
    const p = (getPrefs() || {}).cutThrough || {};
    return p.anthropicKey || process.env.ANTHROPIC_API_KEY || null;
  }

  /** Windows-safe folder name for a Resolve project. */
  function folderName(name) {
    return String(name || 'No project').replace(/[<>:"/\\|?*\u0000-\u001f]+/g, '_').replace(/[. ]+$/g, '').trim() || 'No project';
  }

  /** Every file of one run: <files folder>\<Resolve project>\<label>\ (Jordan 2026-11-06: off the Desktop). */
  function runDir(label = s.label) {
    return path.join(settings().filesDir, folderName(s.project), label);
  }

  function files(label = s.label) {
    const dir = runDir(label);
    return {
      dir,
      claudeEdit: path.join(dir, `claude_edit_${label}.json`),
      day: path.join(dir, `day_${label}.json`),
      prepReport: path.join(dir, `day_prep_${label}.txt`),
      words: path.join(dir, `words_${label}.json`),
      levels: path.join(dir, `levels_${label}.json`),
      motion: path.join(dir, `motion_${label}.json`),
      align: path.join(dir, `align_${label}.txt`),
      transcript: path.join(dir, `transcript_${label}.txt`),
      transcribeReport: path.join(dir, `transcribe_${label}.txt`),
      plan: path.join(dir, `${label}_plan.json`),
      buildReport: path.join(dir, `cut_through_${label}.txt`),
      checkReport: path.join(dir, `check_${label}.txt`),
      compareJson: path.join(dir, `compare_${label}.json`),
      compareHtml: path.join(dir, `compare_${label}.html`),
      videos: path.join(dir, `videos_${label}.json`),
      slate: path.join(dir, `slate_${label}.json`),
      batchDraft: path.join(dir, `batch_${label}.json`),
      manuscript: path.join(dir, `manuscript_${label}.json`)
    };
  }

  /** One video's files: its own Claude edit, removals, review markers and plan. */
  function videoFiles(id, label = s.label) {
    const dir = runDir(label);
    const tag = `${label}__${id}`;
    return { tag, plan: path.join(dir, `${tag}_plan.json`), review: path.join(dir, `review_${tag}.json`),
      removals: path.join(dir, `removals_${tag}.json`), claudeEdit: path.join(dir, `claude_edit_${tag}.json`) };
  }

  /** The multicam's angle layout the plans are cut for (a new layout, e.g. the punch-in angle, re-plans). */
  function layoutKey() {
    return s.day ? JSON.stringify([s.day.angles || [], s.day.punch || null]) : null;
  }

  function writeVideos(m) {
    if (m && !m.layout) m = { ...m, layout: layoutKey() };
    fs.mkdirSync(files().dir, { recursive: true });
    fs.writeFileSync(files().videos, JSON.stringify(m, null, 1), 'utf8');
    forgetDisk();
    s.videos = m;
    noteBatch(m && m.batch);
  }

  // ---- Batches in the queue, across labels (saved in prefs), so a second batch for the same
  // multicam can't go out by accident while one is still waiting at Anthropic (1.2.144).
  function queuedBatches() {
    return ((getPrefs() || {}).cutThrough || {}).queuedBatches || {};
  }

  function setQueuedBatches(q) {
    const p = (getPrefs() || {}).cutThrough || {};
    setPrefs({ cutThrough: { ...p, queuedBatches: q } });
  }

  /** Keep the list in step with this label's batch: in it while live, out once it isn't. */
  function noteBatch(b) {
    if (!b || !b.id) return;
    const q = queuedBatches();
    const live = BATCH_LIVE.includes(b.status);
    if (live === Boolean(q[b.id])) return;
    if (live) {
      if (endedBatches().includes(b.id)) return;   // the queue watch saw it end; this label's file is just behind
      setQueuedBatches({ ...q, [b.id]: { project: s.project, mc: s.mc || (s.day && s.day.multicam) || null, label: s.label,
        videos: Object.keys(b.items || {}).length, requests: Object.values(b.items || {}).reduce((n, x) => n + (x.parts || 1), 0), submittedAt: b.submittedAt || Date.now(), model: b.model || null } });
      watchQueue();
    } else if (b.status === 'ended') {
      batchEnded(b.id, q[b.id], { createdAt: b.createdAt || null, endedAt: b.endedAt || null, counts: b.counts || null });
    } else {
      const next = { ...q };
      delete next[b.id];
      setQueuedBatches(next);
    }
  }

  /** Batch ids already seen ending (newest 50), so one is timed and announced once. */
  function endedBatches() {
    return ((getPrefs() || {}).cutThrough || {}).endedBatches || [];
  }

  function batchTimes(got) {
    return { createdAt: got.created_at ? Date.parse(got.created_at) : null, endedAt: got.ended_at ? Date.parse(got.ended_at) : null,
      counts: got.request_counts || null };
  }

  /**
   * A queued batch has ended (seen by its open label, or by the queue watch while another label
   * is open or EditPanel was closed): out of the queue, one row in cut_through_batches.csv
   * (how long Anthropic took), and onBatchEnded (main: a desktop notification).
   */
  function batchEnded(id, e, t = {}) {
    if (!e || endedBatches().includes(id)) return;
    const p = (getPrefs() || {}).cutThrough || {};
    const q = { ...(p.queuedBatches || {}) };
    delete q[id];
    setPrefs({ cutThrough: { ...p, queuedBatches: q, endedBatches: [...endedBatches(), id].slice(-50) } });
    const startedAt = t.createdAt || e.submittedAt || null;
    const endedAt = t.endedAt || Date.now();
    const minutes = startedAt ? Math.round(((endedAt - startedAt) / 60000) * 10) / 10 : null;
    const c = t.counts || {};
    logBatchTime([startedAt ? new Date(startedAt).toISOString() : '', new Date(endedAt).toISOString(), minutes, e.project, e.mc, e.label,
      e.videos, c.succeeded, c.errored, c.canceled, c.expired, e.model, id]);
    if (onBatchEnded) {
      try { onBatchEnded({ id, project: e.project || null, mc: e.mc || null, label: e.label, videos: e.videos, requests: e.requests || e.videos, minutes, counts: t.counts || null,
        inRun: Boolean(background) || Boolean(headless && headless.holds(e.label, e.project)) }); } catch (_) { /* never stops the queue */ }
    }
    watchQueue();
  }

  /** <files folder>/cut_through_batches.csv: one row per ended batch, to see how long batches take. */
  function logBatchTime(cells) {
    try {
      const dir = settings().filesDir;
      fs.mkdirSync(dir, { recursive: true });
      const csv = path.join(dir, 'cut_through_batches.csv');
      if (!fs.existsSync(csv)) fs.writeFileSync(csv, `${BATCH_TIMES_HEADER}\n`, 'utf8');
      const cell = (v) => {
        if (v == null) return '';
        const str = String(v);
        return /[",\r\n]/.test(str) ? `"${str.replace(/"/g, '""')}"` : str;
      };
      fs.appendFileSync(csv, `${cells.map(cell).join(',')}\n`, 'utf8');
    } catch (_) { /* timing only */ }
  }

  // ---- The queue watch: with onBatchEnded set, every queued batch is checked every 5 minutes
  // (a status check is free: no tokens) while any is queued; off when the queue is empty.
  let watchTimer = null;
  let watching = false;
  function watchQueue() {
    if (background) { background.watchQueue(); return; }   // one watch, the page engine's
    const want = Boolean(onBatchEnded) && Object.keys(queuedBatches()).length > 0 && Boolean(claudeKey() || claudeClient);
    if (want && !watchTimer) {
      watchTimer = setInterval(() => { checkQueue().catch(() => {}); }, BATCH_WATCH_MS);
      if (watchTimer.unref) watchTimer.unref();
    } else if (!want && watchTimer) {
      clearInterval(watchTimer);
      watchTimer = null;
    }
  }

  async function checkQueue() {
    if (watching || !(claudeKey() || claudeClient)) return;
    watching = true;
    try {
      const own = s.videos && s.videos.batch && s.videos.batch.id;
      for (const [id, e] of Object.entries(queuedBatches())) {
        if (id === own && batchTimer) continue;   // the open label checks its own every minute
        let got;
        try {
          got = await claudeApi().messages.batches.retrieve(id);
        } catch (err) {
          if (err && err.status === 404) { const next = { ...queuedBatches() }; delete next[id]; setQueuedBatches(next); }
          continue;
        }
        if (BATCH_LIVE.includes(got.processing_status)) continue;
        if (!queuedBatches()[id]) continue;        // its label saw it end meanwhile
        batchEnded(id, e, batchTimes(got));
      }
    } finally {
      watching = false;
      watchQueue();
    }
  }

  function whenText(ts) {
    const d = new Date(ts);
    return `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  }

  function queuedHere() {
    const b = s.videos.batch;
    return `A batch is already in the queue for ${s.label} (${Object.keys(b.items || {}).length} videos, sent ${whenText(b.submittedAt)}). Wait for it or cancel it.`;
  }

  /**
   * Throws when a batch for this multicam is already in the queue (this label or another), or
   * this label's last batch ended without being collected. Another label's entry is checked with
   * Anthropic first, so one that has finished doesn't block.
   */
  async function assertNoQueuedBatch() {
    const b = s.videos && s.videos.batch;
    if (b && BATCH_LIVE.includes(b.status)) throw new Error(queuedHere());
    if (b && b.id && b.status === 'ended' && !b.collected) throw new Error('The last batch has ended: Collect it first');
    const mc = s.mc || (s.day && s.day.multicam) || null;
    const q = queuedBatches();
    for (const [id, e] of Object.entries(q)) {
      if (b && b.id === id) continue;
      if (e.project !== s.project || e.mc !== mc) continue;
      let status = 'in_progress';
      let got = null;
      try {
        got = await claudeApi().messages.batches.retrieve(id);
        status = got.processing_status;
      } catch (err) {
        if (err && err.status === 404) status = 'gone';
      }
      if (BATCH_LIVE.includes(status)) {
        throw new Error(`A batch for ${mc} is already in the queue: ${e.label} (${e.videos} videos, sent ${whenText(e.submittedAt)}). Wait for it or cancel it from that label.`);
      }
      if (status === 'ended' && got) batchEnded(id, e, batchTimes(got));
      else {
        const next = { ...queuedBatches() };
        delete next[id];
        setQueuedBatches(next);
      }
    }
  }

  /** Videos mode is on (the last Plan was per video) and these are ready to build. */
  function videosToBuild() {
    const m = s.videos;
    if (!m || !m.active) return [];
    return (m.videos || []).filter((v) => v.include && v.plan && v.plan.status === 'planned' && existsQuick(videoFiles(v.id).plan));
  }

  /** Jordan's plain-language direction for Claude, saved per label on this machine. */
  function direction(label = s.label) {
    const p = (getPrefs() || {}).cutThrough || {};
    return (label && (p.directions || {})[label]) || '';
  }

  /** The multicam these settings belong to (angle maps differ between a day's multicams, e.g. MC_2's shifted angles). */
  function mcKey() {
    if (s.day && s.day.only) return `${s.mc}#${s.label}`;             // a Redo reads the same folder, but is its own multicam
    return s.mc || (s.day && s.day.multicam) || '';
  }

  /** This multicam's angle roles (else this project's last saved, else the last project's, else the usual setup), for the day's angles. */
  function angleRoles() {
    const angles = (s.day && s.day.angles) || [];
    const p = (getPrefs() || {}).cutThrough || {};
    const mine = (s.project && mcKey() && ((p.angleRolesByMc || {})[s.project] || {})[mcKey()]) || null;
    // a Redo whose cameras are numbered differently (a conversation the first run took for a solo) starts from the usual setup
    const first = s.day && s.day.only && s.project && ((p.angleRolesByMc || {})[s.project] || {})[s.mc];
    const saved = mine || (s.day && s.day.only && !s.day.same_layout ? {} : first || (s.project && (p.angleRoles || {})[s.project]) || p.lastAngleRoles || {});
    const base = defaultAngleRoles(angles);
    const out = {};
    for (const a of angles) out[a] = ANGLE_ROLES.includes(saved[a]) ? saved[a] : base[a];
    // a folder run's solo close-up is Camera 1 punched in (Prep's day.punch): it is THE close-up
    const punch = s.day && s.day.punch && s.day.punch.angle;
    if (punch && angles.includes(punch)) {
      for (const a of angles) if (out[a] === 'closeup') out[a] = a === 'Camera 2' ? 'side' : 'other';
      out[punch] = 'closeup';
    }
    return out;
  }

  function saveAngleRoles(map) {
    const angles = (s.day && s.day.angles) || [];
    const clean = {};
    for (const a of angles) if (ANGLE_ROLES.includes(map[a])) clean[a] = map[a];
    if (!Object.keys(clean).length) return;
    const p = (getPrefs() || {}).cutThrough || {};
    const next = { ...p, lastAngleRoles: { ...(p.lastAngleRoles || {}), ...clean } };
    if (s.project) {
      // the project-level copy stays as the starting point for this project's next multicam
      next.angleRoles = { ...(p.angleRoles || {}), [s.project]: { ...((p.angleRoles || {})[s.project] || {}), ...clean } };
      if (mcKey()) {
        const proj = (p.angleRolesByMc || {})[s.project] || {};
        next.angleRolesByMc = { ...(p.angleRolesByMc || {}), [s.project]: { ...proj, [mcKey()]: { ...(proj[mcKey()] || {}), ...clean } } };
      }
    }
    setPrefs({ cutThrough: next });
  }

  /** What each slider films on this multicam's conversation: 'everyone' or a person's mic angle (Jordan 2026-11-20). */
  function sliderShows() {
    const angles = (s.day && s.day.angles) || [];
    const p = (getPrefs() || {}).cutThrough || {};
    const saved = (s.project && mcKey() && ((p.sliderShowsByMc || {})[s.project] || {})[mcKey()]) || {};
    const out = {};
    for (const a of angles) if (saved[a] === 'everyone' || angles.includes(saved[a])) out[a] = saved[a];
    return out;
  }

  function saveSliderShows(map) {
    if (!map || typeof map !== 'object' || !s.project || !mcKey()) return;
    const angles = (s.day && s.day.angles) || [];
    const clean = {};
    for (const a of angles) if (a in map) clean[a] = map[a] === 'everyone' || angles.includes(map[a]) ? map[a] : '';
    const p = (getPrefs() || {}).cutThrough || {};
    const proj = (p.sliderShowsByMc || {})[s.project] || {};
    setPrefs({ cutThrough: { ...p, sliderShowsByMc: { ...(p.sliderShowsByMc || {}), [s.project]: { ...proj, [mcKey()]: { ...(proj[mcKey()] || {}), ...clean } } } } });
  }

  /** This multicam's roles in the placer's / Claude's terms. */
  function planRoles() {
    return rolesOf(angleRoles(), (s.day && s.day.angles) || [], sliderShows());
  }

  /** The angle that films the slate screen, per multicam (else this project's last pick, else an angle named "…slate…"). */
  function slateAngle() {
    const angles = (s.day && s.day.angles) || [];
    const p = (getPrefs() || {}).cutThrough || {};
    const proj = s.project ? ((p.slateAnglesByMc || {})[s.project] || {}) : {};
    const saved = s.project ? (mcKey() in proj ? proj[mcKey()] : (p.slateAngles || {})[s.project]) : undefined;
    if (saved === '') return null;                     // turned off
    if (saved && angles.includes(saved)) return saved;
    // a folder run names angles by camera: the slate is always ATEM input 6 = Camera 6 (Jordan 2026-12-14)
    return angles.find((a) => /slate/i.test(a)) || (s.day && s.day.source === 'folder' && angles.includes('Camera 6') ? 'Camera 6' : null);
  }

  function setSlateAngle(angle) {
    if (!s.project || !s.day) throw new Error('Pick a multicam and run Prep first');
    const a = angle && (s.day.angles || []).includes(angle) ? angle : '';
    const p = (getPrefs() || {}).cutThrough || {};
    const next = { ...p, slateAngles: { ...(p.slateAngles || {}), [s.project]: a } };
    if (mcKey()) next.slateAnglesByMc = { ...(p.slateAnglesByMc || {}), [s.project]: { ...((p.slateAnglesByMc || {})[s.project] || {}), [mcKey()]: a } };
    setPrefs({ cutThrough: next });
    forgetDisk();
    emit();
    return snapshot();
  }

  /** The code box drawn on a slate frame (Set code box), per Resolve project; null = find it as usual. */
  function slateBox() {
    const p = (getPrefs() || {}).cutThrough || {};
    const b = s.project ? (p.slateBoxes || {})[s.project] : null;
    const c = b ? slateLib.cleanBox(b) : null;
    return c ? { x: c.x, y: c.y, w: c.w, h: c.h } : null;
  }

  function setSlateBox(box) {
    if (!s.project) throw new Error('Pick a multicam first');
    const c = box ? slateLib.cleanBox(box) : null;
    if (box && !c) throw new Error('Draw a bigger box around the code');
    const p = (getPrefs() || {}).cutThrough || {};
    const boxes = { ...(p.slateBoxes || {}) };
    if (c) boxes[s.project] = { x: +c.x.toFixed(4), y: +c.y.toFixed(4), w: +c.w.toFixed(4), h: +c.h.toFixed(4) };
    else delete boxes[s.project];
    setPrefs({ cutThrough: { ...p, slateBoxes: boxes } });
    emit();
    return snapshot();
  }

  /** One frame of the slate angle for Set code box: the middle of slate clip `index` (wraps). */
  async function slateFrame({ index = 0 } = {}) {
    if (!s.day) throw new Error('Run Prep first');
    const angle = slateAngle();
    if (!angle) throw new Error('Pick the slate angle first');
    const clips = (s.day.picture_clips || []).filter((c) => c.angle === angle && c.path && c.to_sec > c.from_sec);
    if (!clips.length) throw new Error(`No clips found for ${angle} (run Prep again)`);
    const i = ((Math.floor(Number(index) || 0) % clips.length) + clips.length) % clips.length;
    const c = clips[i];
    const t = c.from_sec + (c.to_sec - c.from_sec) / 2;
    const jpeg = await slateLib.grabFrame(ffmpegPath || 'ffmpeg', c.path, Math.max(0, t - c.file_zero_sec));
    return { image: `data:image/jpeg;base64,${jpeg.toString('base64')}`, index: i, count: clips.length,
      clip: path.basename(c.path), box: slateBox(), usual: (({ x, y, w, h }) => ({ x, y, w, h }))(slateLib.SLATE_BOX) };
  }

  /** The saved slate read for this label, when it's of the current slate angle. */
  function slateReads() {
    if (!s.label) return null;
    const file = files().slate;
    const d = memo(`j:${file}`, 5000, () => readJson(file));
    return d && d.angle === slateAngle() && Array.isArray(d.reads) ? d : null;
  }

  function slateInfo() {
    const d = slateReads();
    const live = s.slateRead || null;
    if (!d) return live ? { running: live } : null;
    const read = d.reads.filter((r) => r.code);
    return { running: live, angle: d.angle, frames: d.reads.length, codes: new Set(read.map((r) => r.code)).size,
      unreadable: d.reads.length - read.length, cost: d.cost, madeAt: d.madeAt,
      needsClaude: d.needsClaude || 0, boxMissing: !!d.boxMissing, estimate: d.estimate, hasKey: Boolean(claudeKey() || claudeClient) };
  }

  /** "Never cut from X to Y" rules for this project's multicam (Jordan 2026-11-10). */
  function angleRules() {
    const p = (getPrefs() || {}).cutThrough || {};
    const saved = (s.project && s.mc && ((p.angleRules || {})[s.project] || {})[mcKey()]) || [];
    return angleRulesLib.clean(saved, (s.day && s.day.angles) || []);
  }

  /** The angles a cut can use (not "Don't use") and their roles, for checking rules. */
  function usableAngles() {
    const roles = angleRoles();
    return { angles: ((s.day && s.day.angles) || []).filter((a) => roles[a] !== 'skip'), roles };
  }

  function saveAngleRules({ rules, roles: roleMap, sliderShows: showsMap } = {}) {
    if (!s.project || !s.mc || !s.day) throw new Error('Pick a multicam and run Prep first');
    if (roleMap && typeof roleMap === 'object') saveAngleRoles(roleMap);
    saveSliderShows(showsMap);
    const list = angleRulesLib.clean(rules, s.day.angles || []);
    const { angles, roles } = usableAngles();
    const { errors } = angleRulesLib.check(angles, list, roles);
    if (errors.length) throw new Error(errors[0]);
    const p = (getPrefs() || {}).cutThrough || {};
    const all = { ...(p.angleRules || {}) };
    all[s.project] = { ...(all[s.project] || {}), [mcKey()]: list };
    setPrefs({ cutThrough: { ...p, angleRules: all } });
    emit();
    return snapshot();
  }

  /** The rules a Plan uses: only between usable angles; a set that no longer checks out (roles
   *  changed since) is reported and left out rather than trap the placer. */
  function planRules() {
    const { angles, roles } = usableAngles();
    const list = angleRulesLib.clean(angleRules(), angles);
    if (!list.length) return [];
    const { errors } = angleRulesLib.check(angles, list, roles);
    if (errors.length) { pushLog('plan', `Angle rules not used: ${errors[0]}`); return []; }
    return list;
  }

  /** The transcription pack's Python reads its models from the pack, offline. */
  function pythonEnv(command) {
    const pack = getPack();
    return pack && command === pack.python ? packLib.packEnv(pack) : {};
  }

  // ── setup (this machine) ──────────────────────────────────────
  /** GPU, the pack on the NAS vs the one installed. Cheap; run when the page opens. */
  async function checkSetup() {
    if (s.setup.checking) return snapshot();
    s.setup = { ...s.setup, checking: true };
    emit();
    try {
      const { pack, error } = packLib.availablePack(settings().packFolder);
      const gpus = process.platform === 'win32' ? await packLib.listGpus() : null;
      s.setup = { ...s.setup, gpus, available: pack ? { version: pack.version, bytes: pack.bytes } : null, availableError: error, checkedAt: Date.now() };
    } finally {
      s.setup.checking = false;
      emit();
    }
    return snapshot();
  }

  /** Copy the pack from the NAS, verify, unpack, then load both models once (self-test). */
  async function installPack() {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    if (s.setup.installing) throw new Error('Already installing');
    const st = settings();
    s.setup = { ...s.setup, installing: { phase: 'Starting', bar: 0, error: null }, test: null };
    canceled = false;
    emit();
    try {
      const pack = await packLib.installPack({
        packFolder: st.packFolder,
        root: packRoot,
        onProgress: (pr) => { s.setup.installing = { ...s.setup.installing, ...pr }; emit(); },
        isCanceled: () => canceled
      });
      s.setup.installing = { phase: 'Checking the models', bar: null, error: null };
      emit();
      forgetDisk();
      const test = await packLib.selfTest(pack, path.join(st.pipelineDir, 'pack', 'selftest.py'));
      s.setup = { ...s.setup, installing: null, test };
    } catch (err) {
      s.setup = { ...s.setup, installing: { phase: null, bar: null, error: errMsg(err) } };
    }
    forgetDisk();
    emit();
    await checkSetup().catch(() => {});
    return snapshot();
  }

  /** Re-run the self-test on the installed pack. */
  async function testPack() {
    const pack = getPack();
    if (!pack) throw new Error('No transcription pack installed');
    s.setup = { ...s.setup, test: { running: true } };
    emit();
    s.setup.test = await packLib.selfTest(pack, path.join(settings().pipelineDir, 'pack', 'selftest.py'));
    emit();
    return snapshot();
  }

  function snapshot() {
    // the saved slate notes stay in the worker (Join / Split use them); the page doesn't need them
    const videos = s.videos && (s.videos.slateNotes || s.videos.slateCodes) ? (({ slateNotes, slateCodes, ...rest }) => rest)(s.videos) : s.videos;
    return { ...s, videos, direction: direction(), angleRoles: angleRoles(), sliderShows: sliderShows(), angleRules: angleRules(), settings: settings(), files: s.label ? files() : null,
      slateAngle: slateAngle(), slateBox: slateBox(), slateInfo: slateInfo(), estimate: costEstimate(),
      videosReady: videosToBuild().length,
      queue: queue ? queue.state() : null,
      headless: headless ? headless.state() : null,
      buildAll,
      // the background run's own step, for its progress (this engine's steps are the page's / Build's)
      bg: bg && headless && headless.isRunning() ? bg.live() : null,
      // Cancel can stop it: a child process (Transcribe, the placer, ffmpeg) or the slate read; not a Claude call or a Resolve step
      cancelable: Boolean(child) || Boolean(s.slateRead) || Boolean(claudeAbort) || s.busy === 'score' };
  }

  // ---- Cost + time estimate (1.2.144): learned from this folder's cost log and transcribe reports.
  // Re-read at most every 10 min (it scans the run folder tree on the NAS), and after any step ends.
  const gpuList = () => (background ? background.gpus() : s.setup.gpus) || [];
  let ratesMemo = null;
  function learnedRates() {
    const st0 = settings();
    const key = `${st0.filesDir}|${st0.claudeEffort}|${process.platform === 'win32' ? gpuList().length : 0}`;
    if (ratesMemo && ratesMemo.key === key && Date.now() - ratesMemo.at < 10 * 60 * 1000) return ratesMemo;
    let rows = [];
    try { rows = estimateLib.parseCsv(fs.readFileSync(path.join(st0.filesDir, 'cut_through_costs.csv'), 'utf8')); } catch (_) { /* no runs yet */ }
    const lookup = ratesMemo && ratesMemo.dir === st0.filesDir ? ratesMemo.lookup : estimateLib.makeLookup(st0.filesDir);
    const rates = estimateLib.learnRates(rows, { costOf: (m, u) => claude.costOf(m, u), lookup, effort: st0.claudeEffort });
    const gpu = process.platform === 'win32' && gpuList().length > 0;
    const transcribe = estimateLib.transcribeRate(estimateLib.transcribeReports(st0.filesDir), { gpu });
    ratesMemo = { key, at: Date.now(), dir: st0.filesDir, lookup, rates, transcribe };
    return ratesMemo;
  }

  /** Whole day (after Prep), the ticked videos, and what the planned ones actually cost. */
  function costEstimate() {
    if (!s.day) return null;
    try {
      const { rates, transcribe } = learnedRates();
      const st0 = settings();
      const opts = { model: st0.claudeModel, prices: claude.PRICES };
      const kind = planKind(s.day);
      const dayMin = s.day.length_sec ? s.day.length_sec / 60 : 0;
      const tracks = Math.max(1, micAngles(s.day).length);
      const day = { minutes: dayMin, kind, tracks, ...estimateLib.estimateCost([{ minutes: dayMin, kind }], rates, opts),
        transcribeMin: Math.ceil((dayMin * tracks * transcribe.secPerTrackMin) / 60), transcribeLearned: transcribe.learned };
      const vids = (s.videos && s.videos.videos) || [];
      const tickedList = vids.filter((v) => v.include);
      const ticked = tickedList.length ? { videos: tickedList.length, minutes: tickedList.reduce((t, v) => t + (v.minutes || 0), 0),
        ...estimateLib.estimateCost(tickedList.map((v) => ({ minutes: v.minutes, kind: v.kind })), rates, opts) } : null;
      const planned = tickedList.filter((v) => v.plan && v.plan.status === 'planned' && Number.isFinite(v.plan.cost));
      const spent = planned.length ? { videos: planned.length, usd: Math.round(planned.reduce((t, v) => t + v.plan.cost, 0) * 100) / 100 } : null;
      return { day, ticked, spent, runs: { solo: rates.solo.runs, convo: rates.convo.runs } };
    } catch (_) {
      return null;
    }
  }

  // Log lines can arrive many per second; coalesce pushes to ~8/s.
  let emitTimer = null;
  function emit() {
    if (background) { background.emit(); return; }
    if (emitTimer) return;
    emitTimer = setTimeout(() => {
      emitTimer = null;
      broadcast('cut-through:update', snapshot());
    }, 120);
  }

  function pushLog(step, line) {
    const st = s.steps[step];
    st.log.push(line);
    if (st.log.length > MAX_LOG_LINES) st.log.splice(0, st.log.length - MAX_LOG_LINES);
  }

  /** Nothing is written until this project has its run folder, and the folder can be reached. */
  function needRunFolder() {
    const { runFolder } = settings();
    if (!runFolder) throw new Error('Choose a run folder for this project first');
    if (!fs.existsSync(runFolder)) throw new Error(`Run folder not reachable: ${runFolder}`);
  }

  function begin(step) {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    if (!s.label) throw new Error('Pick a multicam and label first');
    needRunFolder();
    s.busy = step;
    canceled = false;
    fs.mkdirSync(files().dir, { recursive: true });
    s.steps[step] = { ...emptyStep(), status: 'running', startedAt: Date.now() };
    emit();
    return s.steps[step];
  }

  function finish(step, { error = null, report = null, reportFile = null, data = undefined } = {}) {
    const st = s.steps[step];
    st.finishedAt = Date.now();
    st.status = canceled ? 'canceled' : error ? 'failed' : 'done';
    st.error = error;
    if (report) st.report = report;
    st.reportFile = reportFile && fs.existsSync(reportFile) ? reportFile : null;
    if (data !== undefined) st.data = data;
    st.progress = st.status === 'done' && st.progress ? { ...st.progress, pct: 100, overall: 100 } : st.progress;
    s.busy = null;
    child = null;
    if (onStepFinished) {
      try {
        const vids = (s.videos && s.videos.videos) || [];
        onStepFinished({ step, status: st.status, label: s.label, multicam: s.mc, project: s.project, error: st.error,
          videos: vids.filter((v) => v.include).length || vids.length || null });
      } catch (_) { /* never stops the step */ }
    }
    if (ratesMemo) ratesMemo.at = 0;                 // a run just ended: learn the rates again
    refreshFiles();
    applyPendingProject();
    emit();
    maybeCollect();
  }

  /** Run a step's body after begin(): anything it throws ends the step as failed, so the page
   *  is never left showing it as running (and every other step locked). */
  async function inStep(step, st, fn) {
    try {
      return await fn();
    } catch (err) {
      if (s.busy === step && s.steps[step] === st) finish(step, { error: errMsg(err), report: st.log.slice(), reportFile: saveLog(step) });
      return snapshot();
    }
  }

  /** An ended batch that wasn't read yet (something else was running, or EditPanel was closed). */
  function maybeCollect() {
    if (background || inRun()) return;               // the background run collects its own batches
    const b = s.videos && s.videos.batch;
    if (!s.busy && b && b.id && b.status === 'ended' && !b.collected && !b.collectError) {
      setTimeout(() => { if (!s.busy) collectBatch().catch(() => {}); }, 0);
    }
  }

  /** A child process's full output (stdout + stderr, so tracebacks too) as a
   *  file in the run folder that the step's Open report button can open. */
  function saveLog(step) {
    const p = path.join(files().dir, `${step}_${s.label}_log.txt`);
    try { fs.writeFileSync(p, s.steps[step].log.join('\n') + '\n', 'utf8'); return p; } catch (_) { return null; }
  }

  /** "exited with code 1" + the last line that says why (a traceback's last line). */
  function exitError(step, script, code) {
    const last = [...s.steps[step].log].reverse().find((l) => l.trim() && !/^\s*\^+\s*$/.test(l));
    return `${script} exited with code ${code}${last ? `: ${last.trim()}` : ''}`;
  }

  /** Re-read what's on disk for the label: day file, plan file. */
  function refreshFiles() {
    forgetDisk();
    if (!s.label) { s.day = null; s.planKind = null; s.planExists = false; return; }
    const f = files();
    s.day = readJson(f.day);
    s.planKind = s.day ? planKind(s.day) : null;
    s.planExists = fs.existsSync(f.plan);
    s.videos = readJson(f.videos);
    const ms = readJson(f.manuscript);
    s.manuscript = ms ? { file: ms.file, chapters: (ms.chapters || []).map((c) => c.title), words: ms.words || 0 } : null;
    noteBatch(s.videos && s.videos.batch);
    if (s.day && s.steps.prep.status !== 'running') s.steps.prep.data = prepData(s.day);
  }

  function prepData(day) {
    return {
      multicam: day.multicam,
      source: day.source || 'multicam',
      fps: day.fps,
      lengthMin: day.length_sec ? day.length_sec / 60 : null,
      frames: dayFrames(day),
      startTc: frameToTc(0, day),
      endTc: frameToTc(dayFrames(day), day),
      angles: day.angles || [],
      // 'wav' = person mics placed in the multicam; 'camera' = no WAVs used, one
      // angle's own audio (ATEM mix or in-camera, track 1) — see prepare_multicam.py
      audioSource: day.audio_source || 'wav',
      wavMics: day.wav_mics === undefined ? (day.mics || []).length : day.wav_mics,
      cameraAudioAngles: day.camera_audio_angles || [],
      mics: (day.mics || []).map((m) => ({
        name: m.name, angle: m.angle, path: m.path, camera: Boolean(m.camera),
        fromMin: m.from_sec / 60, toMin: m.to_sec / 60,
        found: (() => { try { return fs.existsSync(m.path); } catch (_) { return false; } })()
      })),
      micAngles: micAngles(day)
    };
  }

  /** Steps finished in an earlier session show as done, dated by their file. */
  function inspectEarlier() {
    const f = files();
    const marks = {
      prep: [f.day, f.prepReport],
      transcribe: [f.words, f.transcribeReport],
      plan: [readJson(f.videos)?.active ? f.videos : f.plan, null],
      build: [f.buildReport, f.buildReport],
      check: [f.checkReport, f.checkReport],
      compare: [f.compareHtml, null],
      score: [path.join(f.dir, `score_${s.label}.html`), null]
    };
    for (const key of STEP_KEYS) {
      const [out, rep] = marks[key];
      const t = mtime(out);
      if (!t) { s.steps[key] = emptyStep(); continue; }
      const report = rep ? readLines(rep) || [] : [];
      const failed = key === 'build' && report.some((l) => l.trim().startsWith('✗ STOPPED'));
      const reportFile = [rep, out].find((p) => p && fs.existsSync(p)) || null;
      s.steps[key] = { ...emptyStep(), status: failed ? 'failed' : 'done', earlier: true, finishedAt: t, report, reportFile };
    }
  }

  // ── multicam selector ─────────────────────────────────────────
  async function listMulticams() {
    s.multicamsLoading = true;
    s.multicamsError = null;
    emit();
    // A worker request has no timeout of its own: a hung Resolve would leave "Loading…" up forever.
    let timer = null;
    try {
      const res = await Promise.race([
        sendWorkerRequest({ cmd: 'ct_list_multicams' }, 'resolve'),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Resolve did not answer. If it stays stuck, quit Resolve, end any leftover Resolve process and relaunch.')), LIST_MULTICAMS_TIMEOUT_MS);
        })
      ]);
      s.multicams = res?.data?.multicams || [];
      s.audioTimelines = res?.data?.audio_timelines || [];
      applyProject(res?.data?.project || null);
    } catch (err) {
      s.multicams = [];
      s.audioTimelines = [];
      s.multicamsError = errMsg(err);
    } finally {
      clearTimeout(timer);
      s.multicamsLoading = false;
      emit();
    }
    return snapshot();
  }

  /** A new pick's label: the multicam's name, unless another Resolve project's run already
   *  uses that label (multicams are often all called mc_1) — then the project name is added. */
  function defaultLabel(mc) {
    const base = sanitizeLabel(mc || '');
    const owner = (((getPrefs() || {}).cutThrough || {}).labelProjects || {})[base];
    if (!base || !s.project || !owner || owner === s.project) return base;
    return sanitizeLabel(`${base}_${s.project}`);
  }

  /** Runs from before 1.2.94 left their files on the Desktop (plan in cut_through/plans): move
   *  them into this project's run folder — only when the label isn't another project's. */
  function adoptLegacyFiles(label) {
    if (!label || !s.project) return;
    const owner = (((getPrefs() || {}).cutThrough || {}).labelProjects || {})[label];
    if (owner && owner !== s.project) return;
    const dir = runDir(label);
    const fixed = [`day_${label}.json`, `day_prep_${label}.txt`, `words_${label}.json`, `levels_${label}.json`,
      `transcript_${label}.txt`, `transcribe_${label}.txt`, `cut_through_${label}.txt`, `check_${label}.txt`, `check_${label}.json`,
      `removals_${label}.json`, `review_${label}.json`, `mcdef_${label}.fcpxml`, `mcdef_${label}.fcpxmld`, `${label}_joined.fcpxml`,
      `${label}_joined_ranges.json`, `import_${label}.txt`, ...STEP_KEYS.map((k) => `${k}_${label}_log.txt`)];
    let names = [];
    try { names = fs.readdirSync(desktopDir); } catch (_) { return; }
    const ours = names.filter((n) => fixed.includes(n) || (n.startsWith(`claude_edit_${label}`) && n.endsWith('.json')
      && /^(|_[A-Za-z0-9_.-]+)$/.test(n.slice(`claude_edit_${label}`.length, -5))));
    const moves = ours.map((n) => [path.join(desktopDir, n), path.join(dir, n)]);
    const oldPlan = path.join(settings().pipelineDir, 'plans', `${label}_plan.json`);
    if (fs.existsSync(oldPlan)) moves.push([oldPlan, path.join(dir, `${label}_plan.json`)]);
    if (!moves.length) return;
    fs.mkdirSync(dir, { recursive: true });
    for (const [from, to] of moves) {
      if (fs.existsSync(to)) continue;               // never overwrite a newer run's file
      try { fs.renameSync(from, to); } catch (_) {
        try { fs.cpSync(from, to, { recursive: true }); fs.rmSync(from, { recursive: true, force: true }); } catch (__) { /* leave it */ }
      }
    }
    // the plan points at its review markers by full path
    const planPath = path.join(dir, `${label}_plan.json`);
    const plan = readJson(planPath);
    const review = path.join(dir, `review_${label}.json`);
    if (plan && plan.review_file && plan.review_file !== review && fs.existsSync(review)) {
      try { fs.writeFileSync(planPath, JSON.stringify({ ...plan, review_file: review }, null, 1), 'utf8'); } catch (_) { /* keep */ }
    }
  }

  function show(mc, label, source) {
    // source omitted: the same pick keeps its kind (a run-folder change, the label field) — an audio
    // timeline must never fall back to the multicam Prep (BenWebinarNov2026, 2026-11-12)
    const kind = source || (mc && mc === s.mc ? s.source : 'multicam');
    s.mc = mc || null;
    s.source = kind === 'timeline' || kind === 'folder' ? kind : 'multicam';
    s.marks = null;
    s.label = sanitizeLabel(label || '');
    adoptLegacyFiles(s.label);
    if (s.label) inspectEarlier();
    else s.steps = Object.fromEntries(STEP_KEYS.map((k) => [k, emptyStep()]));
    refreshFiles();
    if (background || inRun()) return;               // the background run asks for its own batches
    pollBatch();
    if (batchLive() && (claudeKey() || claudeClient)) refreshBatch().catch(() => {});
    else maybeCollect();
  }

  /** label omitted = a fresh pick (see defaultLabel); label given = what the editor typed. */
  function select({ mc, label, source }) {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    // source omitted (the label field): the pick keeps its kind
    const src = source || (mc === s.mc ? s.source : 'multicam');
    show(mc, label === undefined || label === null ? defaultLabel(mc) : label || (mc ? defaultLabel(mc) : ''), src);
    const p = (getPrefs() || {}).cutThrough || {};
    const next = background ? { ...p } : { ...p, lastMc: s.mc, lastLabel: s.label, lastProject: s.project, lastSource: s.source };
    if (s.project) {
      if (!background) next.byProject = { ...(p.byProject || {}), [s.project]: { mc: s.mc, label: s.label, source: s.source } };
      if (s.label) next.labelProjects = { ...(p.labelProjects || {}), [s.label]: s.project };
    }
    setPrefs({ cutThrough: next });
    emit();
    return snapshot();
  }

  /** Resolve's open project changed: show what this page last had for that project (its files
   *  stay in their run folders either way — switching never throws work away). Waits out a running step. */
  let pendingProject = null;
  let projectHeld = false;          // the queue is running: Resolve project switches wait (1.2.183)
  function applyProject(name) {
    if (name && name === s.project) pendingProject = null;   // Resolve is back on this project: drop a queued switch
    if (!name || name === s.project) return;
    if (s.busy || projectHeld) { pendingProject = name; return; }   // the queue keeps its project until it ends
    const first = s.project === null;
    s.project = name;
    const p = (getPrefs() || {}).cutThrough || {};
    const saved = (p.byProject || {})[name];
    if (saved) show(saved.mc, saved.label, saved.source);
    else if (!(first && s.label && (p.labelProjects || {})[s.label] === name)) show(null, '');
    emit();
  }

  /** A project switch queued while something ran, now that nothing does. */
  function applyPendingProject() {
    if (!pendingProject || s.busy || projectHeld) return;
    const n = pendingProject;
    pendingProject = null;
    onProject(n);
  }

  function onProject(name) {
    if (name && name === s.project) pendingProject = null;   // back on this project before a queued switch ran
    if (!name || name === s.project) return;
    applyProject(name);
    if (s.project === name) listMulticams().catch(() => {});
  }

  function updateSettings(patch = {}) {
    const p = (getPrefs() || {}).cutThrough || {};
    const next = { ...p };
    for (const k of ['pipelineDir', 'wxPython', 'seqBin', 'anthropicKey', 'claudeModel', 'claudeEffort', 'packFolder']) {
      if (patch[k] !== undefined) next[k] = String(patch[k]).trim();
    }
    // the field shows the default; saving it unchanged must not pin it
    const cur = settings();
    if (patch.pipelineDir !== undefined && next.pipelineDir === defaultPipelineDir({ isPackaged, appDir, resourcesDir })) next.pipelineDir = '';
    if (patch.wxPython !== undefined && cur.pack && next.wxPython === cur.pack.python) next.wxPython = '';
    if (patch.packFolder !== undefined && next.packFolder === packLib.DEFAULT_PACK_FOLDER) next.packFolder = '';
    if (patch.energyHints !== undefined) next.energyHints = !!patch.energyHints;
    if (patch.sliderMotion !== undefined) next.sliderMotion = !!patch.sliderMotion;
    if (patch.round2 !== undefined) next.round2 = !!patch.round2;
    // the LPOS project whose slate names this Resolve project's videos
    if (patch.lposProject !== undefined && s.project) {
      const lp = patch.lposProject && patch.lposProject.id ? { id: String(patch.lposProject.id), name: String(patch.lposProject.name || '') } : null;
      next.lposProjects = { ...(p.lposProjects || {}), [s.project]: lp };
    }
    setPrefs({ cutThrough: next });
    refreshFiles();
    watchQueue();
    emit();
    return snapshot();
  }

  /** A plan names its review file by full path: follow the run to its new folder. */
  function repointPlans(fromDir, toDir) {
    let labels = [];
    try { labels = fs.readdirSync(toDir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return; }
    for (const label of labels) {
      const dir = path.join(toDir, label);
      for (const n of fs.readdirSync(dir).filter((x) => x.endsWith('_plan.json'))) {
        const file = path.join(dir, n);
        const plan = readJson(file);
        if (!plan || typeof plan.review_file !== 'string' || !plan.review_file.startsWith(fromDir + path.sep)) continue;
        try {
          fs.writeFileSync(file, JSON.stringify({ ...plan, review_file: path.join(toDir, path.relative(fromDir, plan.review_file)) }, null, 1), 'utf8');
        } catch (_) { /* the old copy is still there */ }
      }
    }
  }

  /**
   * Set this Resolve project's run folder. Its earlier runs are copied across (the originals stay,
   * and nothing already in the new folder is overwritten) so a finished Transcribe isn't lost.
   * The folder is only saved once the copy has worked.
   */
  async function setRunFolder({ folder } = {}) {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    if (!s.project) throw new Error('Open a Resolve project first');
    const target = String(folder || '').trim();
    if (!target || !path.isAbsolute(target)) throw new Error('Choose a full folder path');
    const from = path.join(settings().filesDir, folderName(s.project));
    const to = path.join(target, folderName(s.project));
    s.busy = 'Copying runs';
    emit();
    try {
      fs.mkdirSync(target, { recursive: true });
      if (path.resolve(from) !== path.resolve(to) && fs.existsSync(from)) {
        await fs.promises.cp(from, to, { recursive: true, force: false, errorOnExist: false });
        repointPlans(from, to);
      }
      const p = (getPrefs() || {}).cutThrough || {};
      setPrefs({ cutThrough: { ...p, runFolders: { ...(p.runFolders || {}), [s.project]: target } } });
    } finally {
      s.busy = null;
    }
    show(s.mc, s.label);
    applyPendingProject();
    emit();
    return snapshot();
  }

  /** Text files in a run folder that name it by full path (plans → review file), and the day file's project:
   *  say the new place. File times stay: they are how a finished step is known. */
  function repointRun(dir, oldDir, project) {
    const ascii = (t) => t.replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);   // as Python writes it
    const inJson = (t) => JSON.stringify(t).slice(1, -1);
    const olds = [...new Set([inJson(oldDir), ascii(inJson(oldDir))])].map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    const named = new RegExp(`(?:${olds.join('|')})(?=["\\\\/])`, 'g');
    for (const n of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
      const file = path.join(dir, n);
      const text = fs.readFileSync(file, 'utf8');
      let next = text.replace(named, () => inJson(dir));
      if (/^day_/.test(n)) next = next.replace(/("project":\s*)"(?:[^"\\]|\\.)*"/, (_, k) => k + JSON.stringify(project));
      if (next === text) continue;
      const { atime, mtime } = fs.statSync(file);
      fs.writeFileSync(file, next, 'utf8');
      fs.utimesSync(file, atime, mtime);
    }
  }

  /**
   * Bring a background shoot into the Resolve project that's open, to build it there: its run folder, and the
   * camera roles and cut rules it was planned with. Nothing is transcribed or planned again. A project with no
   * run folder yet, or one saved on a drive that isn't there, gets the one the shoot's files are in.
   */
  async function moveShoot({ label, project, to, building = false } = {}) {
    if (project === to) return;
    if (to && to === s.project && !(settings().runFolder && fs.existsSync(settings().runFolder))) {
      const folder = ((((getPrefs() || {}).cutThrough || {}).runFolders) || {})[project];
      if (!folder || !fs.existsSync(folder)) throw new Error(`Run folder not found: ${folder || project}`);
      await setRunFolder({ folder });
    }
    if (!s.project) throw new Error('Open a Resolve project first');
    if (to !== s.project) throw new Error(`${s.project} is open in Resolve now, not ${to}`);   // it changed since the click
    if (s.busy) throw new Error(`${s.busy} is still running`);
    headless.move({ label, project, to, building }, (it) => {
      const p = (getPrefs() || {}).cutThrough || {};
      const dirOf = (proj) => path.join((p.runFolders || {})[proj], folderName(proj), it.label);
      const old = (p.runFolders || {})[project] ? dirOf(project) : null;
      const dir = dirOf(to);
      // not reachable is not the same as nothing there: an empty move would start over from Prep
      if (it.done && Object.keys(it.done).some((k) => k !== 'wait' && it.done[k]) && !(old && fs.existsSync(old))) {
        throw new Error(`Run folder not found: ${old || project}`);
      }
      if (old && path.resolve(old) !== path.resolve(dir) && fs.existsSync(old)) {
        if (fs.existsSync(dir)) {
          if (fs.readdirSync(dir).length) throw new Error(`There's already a run in ${dir}`);
          fs.rmdirSync(dir);
        }
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        let renamed = true;
        try { fs.renameSync(old, dir); } catch (_) {
          // another drive, or a file open somewhere: a copy, and the old one stays
          renamed = false;
          try { fs.cpSync(old, dir, { recursive: true, preserveTimestamps: true }); } catch (err) {
            fs.rmSync(dir, { recursive: true, force: true });
            throw err;
          }
        }
        try { repointRun(dir, old, to); } catch (err) {
          if (!renamed) fs.rmSync(dir, { recursive: true, force: true });
          else { fs.renameSync(dir, old); repointRun(old, dir, project); }
          throw err;
        }
      }
      // what each camera is, and the cut rules, are kept per project: the plans were made with these
      const next = { ...p, labelProjects: { ...(p.labelProjects || {}), [it.label]: to } };
      const key = it.redo ? `${it.folder}#${it.label}` : it.folder;
      const roles = ((p.angleRolesByMc || {})[project] || {})[key] || (it.redo ? undefined : (p.angleRoles || {})[project] || p.lastAngleRoles);
      const carry = (name, v) => {
        if (v !== undefined) next[name] = { ...(p[name] || {}), [to]: { ...((p[name] || {})[to] || {}), [key]: v } };
      };
      carry('angleRolesByMc', roles);
      for (const name of ['sliderShowsByMc', 'slateAnglesByMc', 'angleRules']) carry(name, ((p[name] || {})[project] || {})[key]);
      setPrefs({ cutThrough: next });
    });
    forgetDisk();
    emit();
  }

  /** The project's standard bins (FOOTAGE … SFX, GFX, EXPORT): the missing ones are made before
   *  every Build but a Redo's, which adds only what it needs. A bin that can't be made is logged and never stops the Build. */
  async function standardBins(step) {
    try {
      const { made = [], failed = [] } = (await sendWorkerRequest({ cmd: 'create_project_bins' }, 'resolve'))?.data || {};
      if (made.length) pushLog(step, `Bins made: ${made.join(', ')}`);
      if (failed.length) pushLog(step, `⚠ Bins not made: ${failed.join(', ')}`);
    } catch (err) {
      pushLog(step, `⚠ Standard bins not checked: ${errMsg(err)}`);
    }
  }

  // ── Resolve steps ─────────────────────────────────────────────
  async function runStep(step, script, stepSettings) {
    const st = begin(step);
    st.traceId = randomUUID();
    st.progress = { phase: 'Waiting for Resolve', phaseAt: Date.now(), bar: null };
    emit();
    const { pipelineDir } = settings();
    if (step === 'build' && !(s.day && s.day.only)) await standardBins(step);
    try {
      const res = await sendWorkerRequest({ cmd: 'ct_run_step', pipeline_dir: pipelineDir, script, settings: stepSettings, trace_id: st.traceId }, 'resolve');
      const data = res?.data || {};
      return { lines: data.lines || [], error: data.error || null, seconds: data.seconds };
    } catch (err) {
      return { lines: st.log.slice(), error: errMsg(err) };
    }
  }

  /** audioAngle: use that angle's camera audio instead of the mic WAVs ('' = WAVs, or Camera 1 when there are none). */
  async function runPrep({ audioAngle } = {}) {
    if (!s.mc) throw new Error('Pick a multicam first');
    if (s.source === 'folder') return runFolderPrep();
    const started = Date.now();
    const before = stampOf(files().day);            // the file's own clock (the NAS's), not this machine's
    const onlyTimeline = (s.audioTimelines || []).some((t) => t.name === s.mc) && !(s.multicams || []).some((m) => m.name === s.mc);
    if (onlyTimeline && s.source !== 'timeline') s.source = 'timeline';
    const out = s.source === 'timeline'
      ? await runStep('prep', 'prepare_audio.py', { LABEL: s.label, TIMELINE: s.mc, OUT_DIR: runDir() })
      : await runStep('prep', 'prepare_multicam.py', { LABEL: s.label, MC: s.mc, OUT_DIR: runDir(), ...(audioAngle ? { AUDIO_ANGLE: String(audioAngle) } : {}) });
    let error = out.error;
    const f = files();
    if (!error && !wroteSince(f.day, before, started)) error = `day_${s.label}.json was not written`;
    const day = readJson(f.day);
    finish('prep', { error, report: out.lines, reportFile: f.prepReport, data: day && !error ? prepData(day) : null });
    return snapshot();
  }

  /** Headless (overnight) settings for a label: the shoot folder's mixer roles, LTC channel, shift. */
  function headlessSettings(label = s.label) {
    const p = (getPrefs() || {}).cutThrough || {};
    return ((p.headlessRuns || {})[label]) || {};
  }
  function saveHeadless(label, it) {
    const p = (getPrefs() || {}).cutThrough || {};
    const keep = { folder: it.folder, project: it.project, roles: it.roles || {}, ltcChannel: it.ltcChannel || 7, shiftFrames: it.shiftFrames || 0,
      ...(it.syncOnly ? { syncOnly: true } : {}), ...(it.webinar ? { webinar: it.webinar } : {}), ...(it.noMixer ? { noMixer: it.noMixer } : {}) };
    setPrefs({ cutThrough: { ...p, headlessRuns: { ...(p.headlessRuns || {}), [label]: keep } } });
  }

  /** Prep from a shoot folder (headless): prepare_folder.py with the pack's Python, no Resolve. */
  async function runFolderPrep() {
    const hs = headlessSettings();
    const st = begin('prep');
    return inStep('prep', st, async () => {
      const started = Date.now();
      const f = files();
      const before = stampOf(f.day);
      const { pipelineDir, wxPython } = settings();
      const redoFile = path.join(runDir(), `redo_${s.label}.json`);   // some videos of an earlier run
      const script = hs.webinar ? 'prepare_recording.py' : 'prepare_folder.py';
      const sources = path.join(runDir(), `sources_${s.label}.json`);
      if (hs.webinar) {
        fs.mkdirSync(runDir(), { recursive: true });
        fs.writeFileSync(sources, JSON.stringify(hs.webinar.files), 'utf8');
      }
      const roles = Object.entries(hs.roles || {}).map(([ch, a]) => `${ch}=${a}`).join(';');
      const args = hs.webinar ? [path.join(pipelineDir, script), `SOURCES=${sources}`, `LABEL=${s.label}`, `OUT_DIR=${runDir()}`,
        `PROJECT=${s.project || ''}`, ...(ffmpegPath ? [`FFMPEG=${ffmpegPath}`] : [])] : [path.join(pipelineDir, script), `FOLDER=${s.mc}`, `LABEL=${s.label}`, `OUT_DIR=${runDir()}`,
        `MC=${s.label}`, `ROLES=${roles}`, `LTC_CHANNEL=${hs.ltcChannel || 7}`, `AUDIO_SHIFT_FRAMES=${hs.shiftFrames || 0}`,
        `PROJECT=${s.project || ''}`, ...(hs.syncOnly ? ['SYNC_ONLY=1'] : []), ...(hs.noMixer ? [`NO_MIXER=${hs.noMixer}`] : []), ...(fs.existsSync(redoFile) ? [`REDO=${redoFile}`] : []), ...(ffmpegPath ? [`FFMPEG=${ffmpegPath}`] : [])];
      st.progress = { phase: hs.webinar ? 'Reading the recording' : 'Reading the shoot folder', phaseAt: Date.now(), bar: null };
      const res = await runChild('prep', wxPython, args, {
        onLine: (line) => {
          const m = /^▸ (.*)/.exec(line);
          if (!m) return false;
          st.progress = { phase: m[1], phaseAt: Date.now(), bar: null };
          return true;
        }
      });
      let error = res.error || (res.code !== 0 ? exitError('prep', script, res.code) : null);
      if (!error && !wroteSince(f.day, before, started)) error = `day_${s.label}.json was not written`;
      const day = readJson(f.day);
      finish('prep', { error, report: st.log.slice(), reportFile: f.prepReport, data: day && !error ? prepData(day) : null });
      return snapshot();
    });
  }

  /** A Resolve-worker script inside the step that's already running (Build's morning steps). */
  async function workerStep(step, script, stepSettings) {
    const st = s.steps[step];
    // the scripts work in whichever project is open: never carry on in another one
    if (pendingProject && pendingProject !== s.project) return { lines: [], error: `${pendingProject} was opened in Resolve during the Build of ${s.label}` };
    try {
      const res = await sendWorkerRequest({ cmd: 'ct_run_step', pipeline_dir: settings().pipelineDir, script, settings: stepSettings, trace_id: st.traceId }, 'resolve');
      const data = res?.data || {};
      return { lines: data.lines || [], error: data.error || null };
    } catch (err) {
      return { lines: [], error: errMsg(err) };
    }
  }

  /** Build of a Sync only shoot: the footage, the multicam (mics inside when Resolve takes them) and one
   *  timeline of it all, in headless_media.py. No plans, no round 2, no Check. */
  async function buildSync() {
    const out = await runStep('build', 'headless_media.py', { LABEL: s.label, OUT_DIR: runDir(), FOOTAGE_BIN: settings().footageBin || 'FOOTAGE', SEQ_BIN: settings().seqBin || '' });
    saveLog('build');
    finish('build', { error: out.error, report: out.lines, reportFile: path.join(files().dir, `headless_media_${s.label}.txt`) });
    return snapshot();
  }

  async function runBuild({ seqBin } = {}) {
    if (seqBin !== undefined) updateSettings({ seqBin });
    if (s.day && s.day.sync_only) return buildSync();
    const vids = videosToBuild();
    if (s.videos && s.videos.active && !vids.length) throw new Error('No planned videos to build');
    if (!vids.length && !fs.existsSync(files().plan)) throw new Error('No plan for this label yet');
    const bin = settings().seqBin;
    if (isNarration(s.day)) {
      // narration: one audio timeline per chapter, straight from the plans (no multicam, no FCPXML)
      const plans = vids.length ? vids.map((v) => [videoFiles(v.id).plan, v.name]) : [[files().plan, s.label]];
      const out = await runStep('build', 'build_narration.py', { LABEL: s.label, OUT_DIR: runDir(), DAY_FILE: files().day, PLAN_FILES: plans,
        ...(s.day.recording ? { FOOTAGE_BIN: settings().footageBin || 'FOOTAGE' } : {}),
        ...(bin ? { SEQ_BIN: bin } : {}) });
      finish('build', { error: out.error, report: out.lines, reportFile: files().buildReport });
      return snapshot();
    }
    const which = vids.length
      ? { PLAN_FILES: vids.map((v) => [videoFiles(v.id).plan, v.name]) }
      : { PLAN_FILE: files().plan };
    const buildSettings = { LABEL: s.label, OUT_DIR: runDir(), ...which, ...(bin ? { SEQ_BIN: bin } : {}) };
    let pre = null;
    let out;
    if (s.source === 'folder') {
      // headless morning: the footage into the project, the multicam made and checked against the plans
      pre = await runStep('build', 'headless_media.py', { LABEL: s.label, OUT_DIR: runDir(), FOOTAGE_BIN: settings().footageBin || 'FOOTAGE' });
      if (pre.error) {
        finish('build', { error: pre.error, report: pre.lines, reportFile: path.join(files().dir, `headless_media_${s.label}.txt`) });
        return snapshot();
      }
      out = await workerStep('build', 'build_rough_cut.py', buildSettings);
      out = { ...out, lines: [...pre.lines, '', ...out.lines] };
    } else {
      out = await runStep('build', 'build_rough_cut.py', buildSettings);
    }
    let report = out.lines;
    let reportFile = files().buildReport;
    // round 2 (Jordan 2026-12-02): listen to what was built, fix the safe things, rebuild, remove the first build
    const r2Why = out.error ? null : !vids.length ? 'no planned videos found for this label' : !settings().round2 ? 'turned off'
      : !fs.existsSync(files().words) ? `no ${path.basename(files().words)}` : canceled ? 'canceled' : null;
    if (r2Why) {
      pushLog('build', `Round 2 not run: ${r2Why}`);
      try { fs.writeFileSync(path.join(files().dir, `refine_${s.label}.txt`), `Round 2 — ${new Date().toISOString()}\nRound 2 not run: ${r2Why}\n`, 'utf8'); } catch (_) { /* run folder gone */ }
    }
    if (!out.error && !r2Why) {
      const r2 = await runRound2Inside(vids, bin);
      if (r2) {
        report = [...out.lines, '', ...r2.report];
        if (r2.reportFile) reportFile = r2.reportFile;
      }
    }
    if (s.source === 'folder' && !out.error && !canceled) {
      // one multicam left: the first one goes once Build's copy (and round 2) are done with it
      const del = await workerStep('build', 'delete_original_mc.py', { LABEL: s.label, OUT_DIR: runDir() });
      report = [...report, '', ...(del.lines.length ? del.lines : [`First multicam not removed: ${del.error || 'no report'}`])];
    }
    saveLog('build');                                  // the whole Build log (round 2 included) on the NAS
    finish('build', { error: out.error, report, reportFile });
    // mark what's left on the new rough cuts straight away (Jordan looks once, after this)
    if (!out.error && fs.existsSync(files().words)) await runCheck({});
    return snapshot();
  }

  /** Build all (step 7): every ready background shoot, into the project Resolve has open, one after another,
   *  with the normal Build (footage, multicam, every video, round 2, Check markers, bins). Built shoots
   *  are skipped next time; a failed one is tried again. */
  function startBuildAll({ labels = null, project = null } = {}) {
    if (buildAll) throw new Error('Build all is already running');
    if (s.busy) throw new Error(`${s.busy} is still running`);
    const into = s.project;
    if (!into) throw new Error('Open the Resolve project to build into');
    // the button names the project: it changed since the click
    if (project && project !== into) throw new Error(`${into} is open in Resolve now, not ${project}`);
    // labels: Build one shoot (its page's Build); that one builds again even when built before
    const ready = (headless.state().items || []).filter((it) => it.status === 'ready'
      && (labels ? labels.includes(it.label) : !it.finishedAt && !(it.built && it.built.ok)));
    const isBuilt = (it) => Boolean(it.built && it.built.ok);
    if (!ready.length) throw new Error('Nothing ready to build');
    // one that's built stays in its project; with the same name in both, the unbuilt one is meant
    const fresh = ready.filter((it) => !isBuilt(it));
    const here = fresh.length ? fresh : ready.filter((it) => it.project === into);
    if (!here.length) throw new Error(`Open ${ready[0].project} in Resolve to build it again`);
    buildAll = { labels: here.map((it) => it.label), total: here.length, done: 0, current: null, results: [], skipped: ready.length - here.length };
    emit();
    (async () => {
      try {
        for (const it of here) {
          if (canceled && buildAll.results.length) break;
          buildAll.current = it.label;
          emit();
          let ok = false;
          let error = null;
          const t0 = Date.now();
          try {
            if (s.project !== into) throw new Error(`${s.project} is open in Resolve now, not ${into}`);   // switched between two builds
            if (it.project !== into) {
              await moveShoot({ label: it.label, project: it.project, to: into, building: true });
              it.project = into;
            }
            projectHeld = true;                        // the page stays on this shoot until its result is read
            select({ mc: it.folder, label: it.label, source: 'folder' });
            await runBuild({});
            const st = s.steps.build || {};
            ok = st.status === 'done' && !st.error;
            error = ok ? null : (st.error || `Build ${st.status || 'stopped'}`);
          } catch (err) {
            error = errMsg(err);
          }
          if (it.syncOnly) {
            const made = (ok && readJson(path.join(files().dir, `headless_${it.label}.json`))) || {};
            headless.markBuilt(it.label, { ok, error, took: Date.now() - t0, multicam: made.multicam || null, timeline: made.timeline || null,
              micAngles: made.mic_angles || {} }, it.project);
            projectHeld = false;
            applyPendingProject();
            buildAll.results.push({ label: it.label, ok, error });
            buildAll.done += 1;
            emit();
            continue;
          }
          // Check's marks per video, for the shoot's Review list
          let check = null;
          try {
            const cj = readJson(files().checkReport.replace(/\.txt$/, '.json'));
            if (cj && Array.isArray(cj.results)) {
              check = { red: cj.red, yellow: cj.yellow, repeats: cj.repeats,
                videos: cj.results.filter((r) => r.name).map((r) => ({ name: r.name, red: r.red || 0, yellow: r.yellow || 0, repeats: r.repeats || 0 })) };
            }
          } catch (_) { /* no Check */ }
          headless.markBuilt(it.label, { ok, error, took: Date.now() - t0, videos: videosToBuild().length, check,
            names: videosToBuild().map((v) => ({ id: v.id, code: v.code || null, name: v.name })) }, it.project);
          projectHeld = false;
          applyPendingProject();
          buildAll.results.push({ label: it.label, ok, error });
          buildAll.done += 1;
          emit();
        }
      } finally {
        const r = buildAll;
        buildAll = null;
        projectHeld = false;
        emit();
        if (onBuildAllEnded) {
          try { onBuildAllEnded({ built: r.results.filter((x) => x.ok).length, failed: r.results.filter((x) => !x.ok).length, skipped: r.skipped, results: r.results }); } catch (_) { /* never stops */ }
        }
      }
    })();
  }

  /** Round 2 inside the running Build step (its log, progress and trace id). Never fails Build:
   *  anything that goes wrong is reported and the first build stands. */
  async function runRound2Inside(vids, bin) {
    const st = s.steps.build;
    const st0 = settings();
    const R = planRoles();
    const phase = (text, bar = null) => { st.progress = { phase: text, phaseAt: Date.now(), bar }; emit(); };
    const log = (line) => { pushLog('build', line); emit(); };
    // every way out leaves refine_<label>.txt in the run folder, so a quiet round 2 can be read off the NAS
    const leave = (lines) => {
      const file = path.join(files().dir, `refine_${s.label}.txt`);
      try { fs.writeFileSync(file, [`Round 2 — ${new Date().toISOString()}`, ...lines].join('\n') + '\n', 'utf8'); } catch (_) { return null; }
      return file;
    };
    if (!st0.wxPython) { const m = 'Round 2 skipped: no transcription pack Python (Setup)'; log(m); leave([m]); return null; }
    const videos = vids.map((v) => {
      const args = videoArgs(v, { roles: R });
      const vf = videoFiles(v.id);
      return { name: v.name, plan: vf.plan, kind: args.kind, o: placeOpts(v, args, vf.removals, R) };
    }).filter((v) => v.kind !== 'narration');
    if (!videos.length) { const m = 'Round 2 skipped: only narration videos'; log(m); leave([m]); return null; }
    const startedAt = Date.now();
    try {
      const r2 = await round2.runRound2({
        label: s.label, dir: files().dir, files: files(), videos, startedAt,
        ask: async (payload) => (await sendWorkerRequest({ ...payload, trace_id: st.traceId }, 'resolve')).data || {},
        phase, log,
        markOwned: (jobs) => markRenderJobsOwned(jobs),
        isCanceled: () => canceled,
        runPack: (args) => runChild('build', st0.wxPython, args),
        runPlacer: (o) => runPlanner(o, 'build'),
        firstPass: (planFile, v) => firstPassFixes(planFile, v.kind, v.o.removalsFile),
        rebuild: async (planFiles) => {
          const res = await sendWorkerRequest({ cmd: 'ct_run_step', pipeline_dir: st0.pipelineDir, script: 'round2_rebuild.py', trace_id: st.traceId,
            settings: { LABEL: s.label, OUT_DIR: runDir(), PLAN_FILES: planFiles, ...(bin ? { SEQ_BIN: bin } : {}) } }, 'resolve').catch((err) => ({ data: { error: errMsg(err) } }));
          const data = (res && res.data) || {};
          return { error: data.error || null, lines: data.lines || [] };
        },
        refineScript: path.join(st0.pipelineDir, 'refine_check.py')
      });
      if (!r2) { leave(['Round 2 stopped: canceled, first build kept']); return null; }
      if (!r2.reportFile) r2.reportFile = leave(r2.report || []);
      return r2;
    } catch (err) {
      const msg = `Round 2 stopped, first build kept: ${errMsg(err)}`;
      log(msg);
      return { report: [msg], reportFile: leave([msg, ...(err && err.stack ? [String(err.stack)] : [])]) };
    }
  }

  /**
   * The In/Out marked on the multicam in Resolve (source viewer) → a section of the day, in
   * multicam frames. Resolve may give marks from the clip's start or on its timecode clock;
   * both are handled. Out is inclusive in Resolve, so the section ends one frame after it.
   */
  async function readMarks() {
    if (!s.day || !s.mc) throw new Error('Run Prep first');
    const res = await sendWorkerRequest({ cmd: 'ct_mark_in_out', name: String(s.mc) }, 'resolve');
    const d = (res && res.data) || {};
    const total = dayFrames(s.day);
    const { first } = tcClock(s.day);
    const conv = (v) => {
      if (v === null || v === undefined || !Number.isFinite(Number(v))) return null;
      const n = Math.round(Number(v));
      return n > total + 1 && n - first >= 0 && n - first <= total + 1 ? n - first : n;
    };
    const a = conv(d.in);
    const o = conv(d.out);
    if (a === null && o === null) throw new Error(`No In/Out marked on ${s.mc} in Resolve`);
    const from = Math.max(0, a === null ? 0 : a);
    const to = Math.min(total, o === null ? total : o + 1);
    if (to <= from) throw new Error(`The Out on ${s.mc} is before its In`);
    s.marks = { from, to, fromTc: frameToTc(from, s.day), toTc: frameToTc(to, s.day),
      minutes: ((to - from) * tcClock(s.day).fsec) / 60, bin: d.bin || null };
    emit();
    return snapshot();
  }

  /** The rough cuts Build made for this label ("<LABEL> rough cut", one per video). */
  async function roughCuts() {
    const res = await sendWorkerRequest({ cmd: 'list_timelines' }, 'resolve');
    const names = (res?.data?.timelines || []).map((t) => t.name).filter(Boolean);
    const vids = videosToBuild();
    if (vids.length) return vids.map((v) => v.name).filter((n) => names.includes(n));
    const base = `${s.label} rough cut`;
    return names.filter((n) => n.startsWith(base)).sort();
  }

  /** What Check needs to know about one rough cut: its video's kind and Claude's pauses / beats. */
  function checkContext(name) {
    const v = videosToBuild().find((x) => x.name === name);
    if (v) {
      const given = readJson(videoFiles(v.id).removals) || {};
      return { kind: v.kind === 'convo' ? 'convo' : 'solo', pauses: given.pauses || null, beats: given.beats || [], multicam: s.videos.multicam };
    }
    const given = readJson(path.join(files().dir, `removals_${s.label}.json`)) || {};
    return { kind: s.day ? planKind(s.day) : 'solo', pauses: given.pauses || null, beats: given.beats || [], multicam: null };
  }

  /** Check: read each rough cut back from Resolve as it is now, mark what an editor would fix
   *  (red: word cut off, ends mid-sentence, cue kept; yellow: starts / joins mid-sentence, gaps, repeats,
   *  sound with no words, flash shots). Free — no Claude. A re-run replaces its own markers. */
  async function runCheck({ timeline } = {}) {
    if (isNarration(s.day)) throw new Error('Check isn\'t available for narration yet: the build already placed its review markers');
    const f = files();
    const words = readJson(f.words);
    if (!words) throw new Error('Run Transcribe first');
    const st = begin('check');
    st.traceId = randomUUID();
    st.progress = { phase: 'Finding the rough cuts', phaseAt: Date.now(), bar: null };
    emit();
    let error = null;
    const report = [];
    const results = [];
    try {
      const names = timeline ? [String(timeline)] : await roughCuts();
      if (!names.length) throw new Error(`No "${s.label} rough cut" timeline in this project — Build first`);
      if (!words.aligned) report.push('Words NOT aligned to the audio — "Word cut off" is approximate. Re-run Plan to align them.');
      for (const [k, name] of names.entries()) {
        const cx = checkContext(name);
        const multicam = cx.multicam || (readJson(f.plan) || {}).multicam || s.mc || words.multicam || null;
        const { kind, pauses, beats } = cx;
        st.progress = { phase: `Checking ${name}`, phaseAt: Date.now(), bar: names.length > 1 ? Math.round((k / names.length) * 100) : null };
        emit();
        const tl = (await sendWorkerRequest({ cmd: 'ct_read_timeline', name, trace_id: st.traceId }, 'resolve')).data;
        const out = checkTimeline({ timeline: tl, words, kind, multicam, pauses, beats });
        const placed = (await sendWorkerRequest({ cmd: 'ct_set_markers', name, tag: CHECK_TAG,
          markers: out.markers.map(({ frame, color, name: n, note }) => ({ frame, color, name: n, note })), trace_id: st.traceId }, 'resolve')).data || {};
        report.push(...out.lines);
        if (placed.failed) report.push(`  (${placed.failed} marker(s) couldn't be placed)`);
        report.push('');
        results.push({ name, ...out.data, markers: out.markers, placed: placed.placed ?? null });
      }
      const red = results.reduce((n, r) => n + r.red, 0);
      const yellow = results.reduce((n, r) => n + r.yellow, 0);
      const kinds = {};
      for (const r of results) for (const [k, n] of Object.entries(r.kinds)) kinds[k] = (kinds[k] || 0) + n;
      const repeats = results.reduce((n, r) => n + r.repeats, 0);
      st.data = { timelines: results.length, red, yellow, repeats, kinds };
      report.unshift(`Checked ${results.length} timeline(s): ${red} red, ${yellow} yellow, ${repeats} repeat`, '');
      fs.mkdirSync(f.dir, { recursive: true });
      fs.writeFileSync(f.checkReport, report.join('\n') + '\n', 'utf8');
      fs.writeFileSync(f.checkReport.replace(/\.txt$/, '.json'), JSON.stringify({ ...st.data, results }, null, 1), 'utf8');
    } catch (err) {
      error = err instanceof Error ? err.message : errMsg(err);
    }
    finish('check', { error, report, reportFile: error ? null : f.checkReport, data: error ? null : st.data });
    return snapshot();
  }

  /** Every plan this run has, each with the files that explain it. */
  function comparablePlans() {
    const f = files();
    const vids = (s.videos && s.videos.active && s.videos.videos) || [];
    const out = vids.map((v) => ({ id: v.id, kind: v.kind === 'convo' ? 'convo' : 'solo', ...videoFiles(v.id) }));
    if (!out.length) {
      out.push({ id: null, kind: s.day ? planKind(s.day) : 'solo', plan: f.plan,
        removals: path.join(f.dir, `removals_${s.label}.json`), review: path.join(f.dir, `review_${s.label}.json`) });
    }
    return out.map((p) => ({ ...p, data: readJson(p.plan) })).filter((p) => p.data && (p.data.video || []).length);
  }

  /** Compare: each rough cut as it is now in Resolve against the plan it was built from. Read-only
   *  and free. Writes compare_<label>.json (for reading patterns) and .html (for looking). */
  async function runCompare({ timeline } = {}) {
    if (isNarration(s.day)) throw new Error('Compare isn\'t available for narration yet');
    const f = files();
    const words = readJson(f.words);
    if (!words) throw new Error('Run Transcribe first');
    const st = begin('compare');
    st.traceId = randomUUID();
    st.progress = { phase: 'Finding the rough cuts', phaseAt: Date.now(), bar: null };
    emit();
    let error = null;
    let report = [];
    try {
      const plans = comparablePlans();
      if (!plans.length) throw new Error('No plan in this run to compare against');
      const names = timeline ? [String(timeline)] : await roughCuts();
      if (!names.length) throw new Error('No rough cut timeline in this project');
      const levels = readJson(f.levels);
      const results = [];
      const used = {};
      const skipped = [];
      for (const [k, name] of names.entries()) {
        st.progress = { phase: `Comparing ${name}`, phaseAt: Date.now(), bar: names.length > 1 ? Math.round((k / names.length) * 100) : null };
        emit();
        const tl = (await sendWorkerRequest({ cmd: 'ct_read_timeline', name, audio: true, trace_id: st.traceId }, 'resolve')).data;
        const best = plans.map((p) => ({ p, score: compare.planMatch(tl, p.data) })).sort((a, b) => b.score - a.score)[0];
        if (!best || best.score < 0.5) { skipped.push(name); continue; }
        const removals = readJson(best.p.removals);
        results.push(compare.compareTimeline({ timeline: tl, plan: best.p.data, words, removals, review: readJson(best.p.review), levels,
          kind: best.p.kind, pauses: (removals && removals.pauses) || null, beats: (removals && removals.beats) || [], motion: readJson(f.motion) }));
        used[name] = best.p.data;
      }
      if (!results.length) throw new Error(`No plan matches ${names.join(', ')}`);
      const sum = compare.totals(results);
      report = compare.reportLines(results, sum);
      if (skipped.length) report.push(`No matching plan: ${skipped.join(', ')}`);
      st.data = { timelines: sum.timelines, changed: sum.changed, restored: sum.words.restored, cut: sum.words.cut,
        finished: sum.words.finished, clipped: sum.words.clipped, byType: sum.byType };
      fs.mkdirSync(f.dir, { recursive: true });
      fs.writeFileSync(f.compareJson, JSON.stringify({ label: s.label, madeAt: Date.now(), totals: sum, results }, null, 1), 'utf8');
      fs.writeFileSync(f.compareHtml, compare.reportHtml({ label: s.label, results, sum, levels, plans: used }), 'utf8');
    } catch (err) {
      error = err instanceof Error ? err.message : errMsg(err);
    }
    finish('compare', { error, report, reportFile: error ? null : f.compareHtml, data: error ? null : st.data });
    return snapshot();
  }

  /** Score (test, 2026-11-12): would a round-2 pass have caught what the editor fixed? Compare the
   *  reviewed rough cuts, render the as-built snapshots (bin "CT SNAPSHOT"), check every join on the
   *  render, ask Haiku for leftover flubs, then count caught / missed / false alarms per tool.
   *  See cut_through_score.js. */
  async function runScore() {
    const f = files();
    const words = readJson(f.words);
    if (!words) throw new Error('Run Transcribe first');
    const { wxPython, pipelineDir, filesDir } = settings();
    if (!wxPython) throw new Error('No transcription pack Python (Setup)');
    const st = begin('score');
    st.traceId = randomUUID();
    let error = null;
    let out = null;
    try {
      out = await scorer.runScore({
        label: s.label, files: f, words, plans: comparablePlans(), roughCuts,
        ask: async (payload) => (await sendWorkerRequest({ ...payload, trace_id: st.traceId }, 'resolve')).data || {},
        phase: (text, bar = null) => { st.progress = { phase: text, phaseAt: Date.now(), bar }; emit(); },
        log: (line) => { pushLog('score', line); emit(); },
        markOwned: (jobs) => markRenderJobsOwned(jobs),
        runPython: (args) => runChild('score', wxPython, args),
        joinScript: path.join(pipelineDir, 'join_check.py'),
        apiKey: claudeKey(), client: claudeClient, costsDir: filesDir,
        isCanceled: () => canceled
      });
    } catch (err) {
      error = err instanceof Error ? err.message : errMsg(err);
    }
    finish('score', { error, report: out ? out.report : null, reportFile: error || !out ? null : out.reportFile,
      data: error || !out ? null : out.data });
    return snapshot();
  }

  /** Lines streamed from the Resolve worker for a running step (by trace id). */
  function onWorkerLog(traceId, message) {
    if (!traceId || !s.busy) return;
    const st = s.steps[s.busy];                      // undefined while busy is "Reading the slate" / "Copying runs"
    if (!st || st.traceId !== traceId) return;
    const text = String(message);
    if (text.startsWith('▸ ')) {                      // the script saying what it's doing now
      st.progress = { phase: text.slice(2).trim(), phaseAt: Date.now(), bar: null };
    } else {
      pushLog(s.busy, text);
    }
    emit();
  }

  // ── child-process steps ───────────────────────────────────────
  function runChild(step, command, args, { onLine } = {}) {
    return new Promise((resolve) => {
      let proc;
      try {
        proc = spawn(command, args, {
          cwd: settings().pipelineDir,
          windowsHide: true,
          env: { ...process.env, PYTHONUNBUFFERED: '1', PYTHONIOENCODING: 'utf-8', ...(ffmpegPath ? { FFMPEG_PATH: ffmpegPath } : {}), ...pythonEnv(command) }
        });
      } catch (err) {
        resolve({ code: null, error: errMsg(err) });
        return;
      }
      child = proc;
      // the background run gives way to Resolve and EditPanel (its ffmpeg children inherit this on Windows)
      if (background) { try { os.setPriority(proc.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch (_) { /* already gone */ } }
      let spawnError = null;
      const feed = (stream) => {
        let buf = '';
        stream.setEncoding('utf8');
        stream.on('data', (chunk) => {
          buf += chunk;
          const parts = buf.split(/\r\n|\r|\n/);
          buf = parts.pop();
          parts.forEach((line) => line.trim() && handle(line));
        });
        stream.on('end', () => { if (buf.trim()) handle(buf); buf = ''; });
      };
      const handle = (line) => {
        if (onLine && onLine(line)) { emit(); return; }
        pushLog(step, line);
        emit();
      };
      feed(proc.stdout);
      feed(proc.stderr);
      proc.on('error', (err) => { spawnError = err.code === 'ENOENT' ? `Not found: ${command}` : errMsg(err); });
      proc.on('close', (code) => resolve({ code, error: spawnError }));
    });
  }

  async function runTranscribe({ minutes } = {}) {
    if (!s.day) throw new Error('Run Prep first');
    // Build finds angles by the names Prep saved: rename first, never after
    const odd = (s.day.angles || []).filter((a) => !/^Camera \d+$/.test(a) && !/slate/i.test(a));
    if (odd.length) throw new Error(`Rename ${odd.join(', ')} to "Camera N" in Resolve, then Prep again`);
    // a batch's answers point at this words file by token number: a new transcript would put
    // Claude's cuts on the wrong words, so it waits until the batch is collected or discarded
    const b = s.videos && s.videos.batch;
    if (b && (b.status === 'draft' || batchLive() || (b.status === 'ended' && !b.collected))) {
      throw new Error('A batch is waiting on this transcript — collect, cancel or discard it first');
    }
    const st = begin('transcribe');
    const { pipelineDir, wxPython } = settings();
    const mins = Number(minutes) > 0 ? Number(minutes) : 0;
    // Expected minutes per track (all sources on one angle share a track, as in
    // transcribe.py), in run order, so the bar covers the whole run.
    const spans = new Map();
    (s.day.mics || []).forEach((m) => {
      const sp = spans.get(m.angle) || { from: m.from_sec, to: m.to_sec };
      spans.set(m.angle, { from: Math.min(sp.from, m.from_sec), to: Math.max(sp.to, m.to_sec) });
    });
    // one speaker: a second, verbatim pass (Z8 — hears the restarts and "uh"s the clean pass drops)
    const verbatim = spans.size === 1;
    const plan = [...spans.entries()].flatMap(([angle, sp]) => {
      const total = Math.max(0, (sp.to - sp.from) / 60);
      const one = { angle, totalMin: mins ? Math.min(total, mins) : total };
      return verbatim ? [one, { ...one, angle: `${angle} (verbatim)` }] : [one];
    });
    const grand = plan.reduce((a, m) => a + m.totalMin, 0) || 1;
    let micIdx = -1;
    let lastAngle = null;
    st.progress = { angle: null, pct: 0, doneMin: 0, totalMin: 0, mic: 0, mics: plan.length, overall: 0, phase: 'Starting' };
    const started = Date.now();
    const before = stampOf(files().words);            // the file's own clock (the NAS's), not this machine's
    const args = [path.join(pipelineDir, 'transcribe.py'), s.label, `dir=${runDir()}`, ...(mins ? [`minutes=${mins}`] : []),
      ...(verbatim ? ['verbatim=1'] : [])];
    const res = await runChild('transcribe', wxPython, args, {
      onLine: (line) => {
        const r = parseRead(line);
        if (r) {
          // reading the audio (a long camera file off the NAS takes minutes): its own bar
          const phase = `Reading audio ${r.file}/${r.files} · ${r.name} · ${Math.round(r.mb)} MB`;
          if (st.progress.phase !== phase && !String(st.progress.phase || '').startsWith(`Reading audio ${r.file}/`)) st.progress.phaseAt = Date.now();
          st.progress = { ...st.progress, stage: 'read', phase, overall: null, bar: Math.round(100 * ((r.file - 1) + r.pct / 100) / r.files) };
          return true;
        }
        const p = parseProgress(line);
        if (!p) {
          const t = line.trim();
          // after the words: each its own part with its own % (the transcript's 100% isn't the step's)
          const al = /^Aligning words to the audio(?: (\d+)%)?…$/.exec(t);
          if (al) {
            const on = st.progress.stage === 'align';
            st.progress = { ...st.progress, stage: 'align', phase: 'Aligning words to the audio', phaseAt: on ? st.progress.phaseAt : Date.now(),
              overall: null, bar: al[1] ? Number(al[1]) : on ? st.progress.bar : 0 };
            return Boolean(al[1]);
          }
          if (/^Measuring loudness/.test(t)) {
            st.progress = { ...st.progress, stage: 'measure', phase: t.replace(/…$/, ''), phaseAt: Date.now(), overall: null, bar: null };
            return false;
          }
          if (t.endsWith('…')) st.progress = { ...st.progress, phase: t.replace(/…$/, ''), phaseAt: Date.now(), bar: null };
          return false;
        }
        if (p.angle !== lastAngle) { micIdx += 1; lastAngle = p.angle; }
        const before = plan.slice(0, Math.max(0, micIdx)).reduce((a, m) => a + m.totalMin, 0);
        const overall = Math.min(100, Math.round(100 * (before + p.doneMin) / grand));
        st.progress = { ...p, mic: micIdx + 1, mics: plan.length, overall, stage: null, phase: null, bar: null };
        return true;
      }
    });
    let error = res.error;
    if (!error && res.code !== 0 && !canceled) error = exitError('transcribe', 'transcribe.py', res.code);
    const f = files();
    if (!error && !canceled && !wroteSince(f.words, before, started)) error = `words_${s.label}.json was not written`;
    // Success: the script's own report. Failure/cancel: this run's output (an
    // older transcribe_<LABEL>.txt would hide the traceback).
    if (error || canceled) {
      finish('transcribe', { error: canceled ? null : error, report: st.log.slice(), reportFile: saveLog('transcribe') });
    } else {
      finish('transcribe', { report: readLines(f.transcribeReport) || st.log.slice(), reportFile: f.transcribeReport });
    }
    return snapshot();
  }

  function cancel() {
    if (s.setup.installing && s.setup.installing.phase) { canceled = true; return snapshot(); }
    if (s.slateRead) canceled = true;                 // the slate read checks this between frames (OCR has no child)
    if (claudeAbort) { canceled = true; claudeAbort.abort(); }
    if (s.busy === 'score') canceled = true;          // Score checks this between renders / reads
    if (!child) return snapshot();
    canceled = true;
    killTree(child);
    return snapshot();
  }

  // The placer: takes the day + words files (+ Claude's edit and the levels) and writes
  // <run folder>/<LABEL>_plan.json (the build's input).
  // Solo and conversations both go through place_cuts.py.
  const PLACER = 'place_cuts.py';
  function placerArgs({ wide, extra, punch, skip, removalsFile, levelsFile, motionFile, nocut, talker, reviewFile }) {
    return [...(motionFile ? [`motion=${motionFile}`] : []),
      ...(nocut || []).map((r) => `nocut=${r}`), ...(wide ? [`wide=${wide}`] : []),
      ...(punch ? [`punch=${punch}`] : []), ...[].concat(extra || []).map((x) => `extra=${x}`), ...(skip || []).map((x) => `skip=${x}`),
      ...(removalsFile ? [`removals=${removalsFile}`] : []), ...(levelsFile ? [`levels=${levelsFile}`] : []),
      ...(talker ? [`talker=${talker}`] : []), ...(reviewFile ? [`review=${reviewFile}`] : [])];
  }
  function runPlanner(o, step = 'plan') {
    const f = o.files;
    const planFile = o.planFile || f.plan;
    fs.mkdirSync(path.dirname(planFile), { recursive: true });
    return runChild(step, pythonCmd, [path.join(settings().pipelineDir, PLACER), f.words, f.day, planFile,
      `start=${o.start}`, `end=${o.end}`, ...placerArgs(o), ...(o.cuts || []).map((c) => `cut=${c}`),
      ...(o.trims || []).map(([a, b]) => `trim=${a}-${b}`), ...(o.keeps || []).map(([a, b]) => `keep=${a}-${b}`)]);
  }

  /** Before any Claude edit: words pinned to the audio (WhisperX) and per-frame levels (cut
   *  placement). Each runs once per label. Returns an error message, or null. */
  async function ensureAudioPrep(st, f, st0) {
    if (!fs.existsSync(f.align)) {
      st.progress = { phase: 'Aligning words to the audio', phaseAt: Date.now(), bar: null };
      emit();
      const al = await runChild('plan', st0.wxPython, [path.join(st0.pipelineDir, 'transcribe.py'), s.label, `dir=${runDir()}`, 'align_only=1'], {
        onLine: (line) => {
          const r = parseRead(line);
          if (r) {
            st.progress = { ...st.progress, phase: `Aligning words · reading ${r.name} · ${Math.round(r.mb)} MB`, bar: r.pct };
            return true;
          }
          const m = /^Aligning words to the audio (\d+)%/.exec(line.trim());
          if (m) {
            st.progress = { ...st.progress, phase: 'Aligning words to the audio', bar: Number(m[1]) };
            return true;
          }
          return false;
        }
      });
      if (canceled) return null;
      // unaligned word times cut words in half (Elevate, 2026-11-06: LP1 had no WhisperX and
      // Plan carried on quietly) — stop instead, and say why
      if (al.error || al.code !== 0 || !fs.existsSync(f.align)) {
        return 'Words not aligned to the audio, so cuts would clip words. WhisperX is missing or failed in the Whisper Python (see report).';
      }
    }
    if (!fs.existsSync(f.levels)) {
      st.progress = { phase: 'Measuring the audio (levels for cut placement)', phaseAt: Date.now(), bar: null };
      emit();
      const lv = await runChild('plan', st0.wxPython, [path.join(st0.pipelineDir, 'transcribe.py'), s.label, `dir=${runDir()}`, 'levels_only=1'], {
        onLine: (line) => {
          const r = parseRead(line);
          if (!r) return false;
          st.progress = { ...st.progress, phase: `Measuring the audio · ${r.name} · ${Math.round(r.mb)} MB`, bar: r.pct };
          return true;
        }
      });
      if (lv.error || lv.code !== 0 || !fs.existsSync(f.levels)) {
        return lv.error || exitError('plan', 'transcribe.py levels_only', lv.code);
      }
    }
    await ensureSliderMotion(st, f, st0);
    return null;
  }

  /** When each slider angle is actually moving (Jordan 2026-11-10, on trial): read once per angle
   *  per label from the slider's own video. A failure only logs — Plan carries on without it. */
  async function ensureSliderMotion(st, f, st0) {
    if (!st0.sliderMotion || !s.day) return;
    const sliders = planRoles().slider;
    if (!sliders.length) return;
    const have = readJson(f.motion) || {};
    const ff = ffmpegPath || 'ffmpeg';
    const frameSec = s.day.frame_sec[0] / s.day.frame_sec[1];
    for (const angle of sliders) {
      if (have[angle] || canceled) continue;
      // the angle's picture clips (Prep from 1.2.126); an older day: its camera clips with sound
      const clips = (s.day.picture_clips || s.day.camera_audio || []).filter((c) => c.angle === angle && c.path && c.to_sec > c.from_sec);
      if (!clips.length) { pushLog('plan', `Slider motion: no clips found for ${angle} (run Prep again)`); continue; }
      st.progress = { phase: `Reading when the slider moves (${angle})`, phaseAt: Date.now(), bar: 0 };
      emit();
      try {
        const r = await motion.sliderMotion({ ffmpeg: ff, clips, frameSec,
          onProgress: (k, n) => { st.progress = { ...st.progress, bar: Math.round((k / n) * 100) }; emit(); },
          onProc: (p) => { child = p; } });
        have[angle] = r;
        fs.writeFileSync(f.motion, JSON.stringify(have, null, 1), 'utf8');
        pushLog('plan', `Slider motion (${angle}): ${r.report}`);
      } catch (err) {
        if (!canceled) pushLog('plan', `Slider motion (${angle}) not read: ${err.message} — Plan carries on without it`);
      }
    }
  }

  async function runPlan({ start, end, roles: roleMap, sliderShows: showsMap, delivery, direction: note, useMarks = false } = {}) {
    if (!s.day) throw new Error('Run Prep first');
    const kind = planKind(s.day);
    const f = files();
    if (!fs.existsSync(f.words)) throw new Error('Run Transcribe first');
    const total = dayFrames(s.day);
    // a section of the day (to test on a few minutes instead of the whole recording)
    if (useMarks) await readMarks();                 // read them again: Jordan may have moved them
    const fromF = useMarks ? s.marks.from : parseSection(start, s.day);
    const toF = useMarks ? s.marks.to : parseSection(end, s.day);
    const a = fromF === null ? 0 : fromF;
    const b = toF === null ? total : toF;
    if (b <= a) throw new Error('To must be after From');
    const st0 = settings();
    if (!claudeKey() && !claudeClient) throw new Error('Add a Claude API key in Settings below');
    if (note !== undefined) {
      const p = (getPrefs() || {}).cutThrough || {};
      setPrefs({ cutThrough: { ...p, directions: { ...(p.directions || {}), [s.label]: String(note).trim().slice(0, 4000) } } });
    }
    const st = begin('plan');
    st.progress = { phase: 'Getting ready', phaseAt: Date.now(), bar: null };
    emit();
    const started = Date.now();
    const before = stampOf(files().plan);            // the file's own clock (the NAS's), not this machine's
    // what each angle is: the page's roles (saved for this project), else the saved/usual ones
    if (roleMap && typeof roleMap === 'object') saveAngleRoles(roleMap);
    saveSliderShows(showsMap);
    const R = planRoles();
    const extras = [...new Set([...R.slider, ...R.side, ...R.other])].filter((x) => x !== R.punch && x !== R.wide);
    const o = { files: f, start: Math.round(a), end: Math.round(b), wide: R.wide, punch: R.punch || null, extra: extras, skip: R.skip,
      roles: R };
    // solo and conversations: Claude edits, place_cuts.py places. First the words pinned to the
    // audio and the per-frame levels (each once per label; see ensureAudioPrep).
    const prepErr = await ensureAudioPrep(st, f, st0);
    if (canceled) {
      finish('plan', { error: null, report: st.log.slice(), reportFile: saveLog('plan') });
      return snapshot();
    }
    if (prepErr) {
      finish('plan', { error: prepErr, report: st.log.slice(), reportFile: saveLog('plan') });
      return snapshot();
    }
    o.levelsFile = f.levels;
    if (st0.sliderMotion && fs.existsSync(f.motion)) o.motionFile = f.motion;
    o.nocut = planRules();
    // Claude edits: every removal and every shot; place_cuts.py places the cuts
    st.progress = { phase: 'Claude is reading the transcript', phaseAt: Date.now(), bar: null };
    emit();
    try {
      const out = await claude.planWithClaude({
        label: s.label, wordsPath: f.words, dayPath: f.day, outDir: f.dir, costsDir: settings().filesDir,
        promptPath: path.join(st0.pipelineDir, 'editor_briefs', briefFor(kind)),
        manuscript: kind === 'narration' ? narrationLib.sliceText(readJson(f.manuscript), null) : '',
        start: o.start, end: o.end, apiKey: claudeKey(), model: st0.claudeModel, effort: st0.claudeEffort, energy: st0.energyHints, sliderMoving: !!o.motionFile, noCut: o.nocut,
        kind, minutes: (o.end - o.start) * tcClock(s.day).fsec / 60,
        delivery: kind === 'narration' ? 'narration' : claude.DELIVERY[delivery] ? delivery : (kind === 'convo' ? 'convo' : 'scripted'),
        roles: { wide: o.wide || undefined, punch: o.punch || undefined, extra: o.extra, slider: o.roles.slider, side: o.roles.side,
          other: o.roles.other, skip: o.skip, sliderShows: o.roles.sliderShows },
        direction: direction(),
        client: claudeClient,
        signal: claudeSignal(),
        log: (line) => { pushLog('plan', line); emit(); },
        onEvent: (ev) => {
          if (ev.type === 'writing' && !String(st.progress.phase).startsWith('Claude is writing')) {
            st.progress = { phase: 'Claude is writing the edit', phaseAt: Date.now(), bar: null };
            emit();
          }
        }
      });
      out.lines.forEach((line) => pushLog('plan', line));
      o.removalsFile = out.removalsFile;
    } catch (err) {
      const msg = err instanceof Error ? err.message : errMsg(err);   // SDK errors carry status + message
      pushLog('plan', `✗ ${msg}`);
      finish('plan', { error: canceled ? null : `Claude: ${msg}`, report: st.log.slice(), reportFile: saveLog('plan') });
      return snapshot();
    } finally {
      claudeAbort = null;
    }
    st.progress = { phase: 'Placing the cuts on the waveform', phaseAt: Date.now(), bar: null };
    emit();
    const res = await runPlanner(o);   // the Claude edit's placer, solo or conversation
    let error = res.error;
    if (!error && res.code !== 0) error = exitError('plan', PLACER, res.code);
    if (!error && !wroteSince(f.plan, before, started)) error = `${s.label}_plan.json was not written`;
    if (!error) error = await secondPass(o, kind);
    // a section plan replaces a per-video one: Build makes the one "<LABEL> rough cut" again
    if (!error && s.videos && s.videos.active) writeVideos({ ...s.videos, active: false });
    finish('plan', { error, report: st.log.slice(), reportFile: error ? saveLog('plan') : f.claudeEdit,
      data: error ? null : planSummary(readJson(f.plan)) });
    return snapshot();
  }

  /** Second pass (Jordan 2026-11-06): Check the plan before anything is built and fix the easy,
   *  mechanical things — gaps left at joins, pauses over the rule, dead air at the head/tail,
   *  wordless slivers, words a cut went through — by placing the cuts once more with those
   *  trims/keeps. One build afterwards, so no extra timelines or multicam copies. No Claude. */
  /** Check's second-pass fixes for a plan file (what secondPass hands the placer). */
  function firstPassFixes(planFile, kind, removalsFile) {
    const words = readJson(files().words);
    const plan = readJson(planFile);
    if (!words || !plan) return null;
    const given = readJson(removalsFile) || {};
    const out = checkTimeline({ timeline: planTimeline(plan), words, kind, multicam: plan.multicam, pauses: given.pauses || null, beats: given.beats || [] });
    return { trims: out.fixes.trims, keeps: out.fixes.keeps };
  }

  async function secondPass(o, kind) {
    if (kind === 'narration') return null;          // Check reads picture; narration has none (v1)
    const f = o.files;
    const planFile = o.planFile || f.plan;
    const words = readJson(f.words);
    const plan = readJson(planFile);
    if (!words || !plan) return null;
    const given = readJson(o.removalsFile) || {};
    const pauses = given.pauses || null;
    const beats = given.beats || [];
    const first = checkTimeline({ timeline: planTimeline(plan), words, kind, multicam: plan.multicam, pauses, beats });
    const { trims, keeps, fixed } = first.fixes;
    if (!trims.length && !keeps.length) {
      pushLog('plan', 'Second pass: nothing to fix');
      return null;
    }
    setPlanPhase('Second pass: fixing gaps, pauses and cut words');
    const res = await runPlanner({ ...o, trims, keeps });
    if (res.error || res.code !== 0) return res.error || exitError('plan', `${PLACER} (second pass)`, res.code);
    const after = checkTimeline({ timeline: planTimeline(readJson(planFile) || plan), words, kind, multicam: plan.multicam, pauses, beats });
    const what = Object.entries(fixed).map(([k, n]) => `${k.toLowerCase()} × ${n}`).join(', ');
    pushLog('plan', `Second pass fixed ${what}; left for you: ${after.data.red} red, ${after.data.yellow} yellow (marked after Build)`);
    return null;
  }

  function setPlanPhase(phase) {
    const st = s.steps.plan;
    st.progress = { phase, phaseAt: Date.now(), bar: null };
    emit();
  }

  // ── videos: one plan per video, live or as a Message Batch ────
  function lposClient() {
    const c = getLpos();
    return c && (typeof c.isConfigured !== 'function' || c.isConfigured()) ? c : null;
  }

  /** LPOS's slate notes from the shoot's date (a day either side: the camera's date is UTC) in every
   *  project; the project whose ATEM start / stop rows line up with this footage's recordings wins.
   *  → { lp: {id, name, byDate}, notes } or null. Remembered per label (the background run asks again). */
  const slateDateMemo = new Map();
  async function slateByDate() {
    const date = s.day && s.day.shoot_date;
    const c = lposClient();
    if (!date || !c) return null;
    const key = `${s.label}|${date}`;
    if (slateDateMemo.has(key)) return slateDateMemo.get(key);
    const near = new Set([-1, 0, 1].map((d) => new Date(Date.parse(`${date}T12:00:00Z`) + d * 86400000).toISOString().slice(0, 10)));
    const data = await c.listProjects();
    const projects = (data?.projects || []).map((p) => ({ id: String(p.projectId || p.id || ''), name: p.name || p.projectId })).filter((p) => p.id);
    let best = null;
    for (const p of projects) {
      let notes;
      try { notes = ((await c.getSlateNotes(p.id)) || {}).notes || []; } catch { continue; }
      for (const run of videosLib.shootDays(notes.filter((n) => n.date && near.has(n.date)))) {
        if (!run.some((n) => n.code && n.code !== 'ATEM')) continue;
        const fit = videosLib.slateOffset(s.day, run);
        if (fit.matched > 0 && (!best || fit.matched > best.fit.matched || (fit.matched === best.fit.matched && fit.codesInside > best.fit.codesInside))) {
          best = { lp: { id: p.id, name: p.name, byDate: date }, notes: run, fit };
        }
      }
    }
    slateDateMemo.set(key, best);
    return best;
  }

  async function listLposProjects() {
    const c = lposClient();
    s.lposLoading = true;
    s.lposError = null;
    emit();
    try {
      if (!c) throw new Error('LPOS not connected');
      const data = await c.listProjects();
      s.lposProjects = (data?.projects || []).map((p) => ({ id: p.projectId || p.id, name: p.name || p.projectId, client: p.clientName || '' }))
        .filter((p) => p.id).sort((a, b) => `${a.client} ${a.name}`.localeCompare(`${b.client} ${b.name}`));
    } catch (err) {
      s.lposProjects = [];
      s.lposError = errMsg(err);
    } finally {
      s.lposLoading = false;
      emit();
    }
    return snapshot();
  }

  function batchLive() {
    return Boolean(s.videos && s.videos.batch && BATCH_LIVE.includes(s.videos.batch.status));
  }

  /**
   * Split the day into videos: Prep's recordings + the LPOS slate's J-codes (+ the words, to cut in
   * a pause and to tell solo from conversation). offsetSec: '' = work it out from the slate.
   * Earlier choices (tick, type, name) and plans stay with a video that comes back unchanged.
   */
  async function findVideos({ offsetSec, firstCode, again = null, marks: newMarks = null, spans: newSpans, noSlate = false, requireLpos = false } = {}) {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    if (isNarration(s.day)) throw new Error('Narration splits by chapter: load the manuscript instead');
    needRunFolder();
    if (!s.day) throw new Error('Run Prep first');
    const f = files();
    const words = readJson(f.words);
    if (!words) throw new Error('Run Transcribe first');
    const only = (s.day.only && s.day.only.length) ? s.day.only : null;   // a Redo: exactly these, as the first run had them
    if (only) noSlate = true;
    if (batchLive()) throw new Error('A batch is still running for these videos — cancel it or wait');
    const ended = s.videos && s.videos.batch;
    if (ended && ended.id && ended.status === 'ended' && !ended.collected) throw new Error('The last batch has ended: Collect it first');
    // again = the last Find's saved slate notes + offset (Join / Split): the LPOS slate is not read
    // again, so rows added since (another day on the same times of day) can't change every code
    // noSlate: skip LPOS's slate log (a background run naming videos from the Camera 6 read alone)
    // in the background the open Resolve project says nothing about the shoot: only the date does
    let lp = again ? (again.lpos || null) : noSlate || background ? null : settings().lposProject;
    let found_ = null;
    // a background run, or a folder run with no linked LPOS project: the slate logged on the shoot's date, from whichever project has it
    if (!lp && !again && !noSlate && s.day && s.day.source === 'folder') {
      found_ = await slateByDate();
      if (found_) lp = found_.lp;
    }
    // a background run naming videos from LPOS alone: no slate found is a failed read, not "no slate"
    if (requireLpos && !again && !noSlate && !lp) {
      throw new Error(s.day && s.day.shoot_date ? `no LPOS slate notes from ${s.day.shoot_date} line up with this footage`
        : 'the footage has no recording date to find its LPOS slate by');
    }
    let notes = [];
    let first = '';
    let offset;
    let shootDay = null;
    if (again) {
      notes = again.slateNotes;
      first = again.firstCode || '';
      offset = again.offset;
      shootDay = again.shootDay || null;
    } else {
      if (lp) {
        const c = lposClient();
        if (!c) throw new Error('LPOS not connected — pick "No slate" to split by recordings only');
        const data = found_ ? { notes: found_.notes } : await c.getSlateNotes(lp.id);
        notes = Array.isArray(data?.notes) ? data.notes : [];
      }
      first = lp ? String(firstCode || '').trim() : '';
      if (first) {
        notes = videosLib.notesFrom(s.day, notes, first);
        if (!notes) throw new Error(`${first} isn't on this slate`);
      } else if (lp && notes.length) {
        // no first code: the shoot day that fits this multicam's recordings (rows carry their date since 2026-11-10)
        const pick = videosLib.pickShootDay(s.day, notes);
        notes = pick.notes;
        shootDay = { date: pick.date, days: pick.days, sure: pick.sure };
      }
      const auto = videosLib.slateOffset(s.day, notes);
      const manual = offsetSec !== undefined && offsetSec !== null && String(offsetSec).trim() !== '' && Number.isFinite(Number(offsetSec));
      offset = { used: manual ? Number(offsetSec) : auto.offsetSec, auto: auto.offsetSec, manual, hours: auto.hours, seconds: auto.seconds, matched: auto.matched };
    }
    const used = offset.used;
    // the visual slate read: Join / Split use the one the last Find used (not the file again)
    const reads = only ? null : again ? (again.slateCodes || null) : ((slateReads() || {}).reads || null);
    const joins = (s.videos && Array.isArray(s.videos.joins)) ? s.videos.joins : [];
    const marks = newMarks || ((s.videos && Array.isArray(s.videos.marks)) ? s.videos.marks : []);
    // marker spans: undefined = keep the saved ones, null = back to slate / recordings
    const spans = only || (newSpans === null ? [] : (newSpans || (s.videos && Array.isArray(s.videos.markerSpans) ? s.videos.markerSpans : [])));
    const found = videosLib.findVideos({ day: s.day, words, notes, offsetSec: used, label: s.label, firstCode: first, reads, joins, marks, spans });
    const before = (s.videos && s.videos.videos) || [];
    const old = new Map(before.map((v) => [v.id, v]));
    // plans made before the punch-in angle (no layout saved) or for another layout are made again
    const sameLayout = !s.videos || (s.videos.layout ? s.videos.layout === layoutKey() : !(s.day && s.day.punch));
    // a video whose range didn't move keeps its id (its plan file is named by it), even when a join
    // earlier in the day renumbered the ones after it
    const byRange = new Map(before.map((v) => [`${v.from}-${v.to}`, v]));
    const taken = new Set();
    for (const v of found) {
      const o = byRange.get(`${v.from}-${v.to}`);
      if (o && !taken.has(o.id)) { v.id = o.id; taken.add(o.id); }
    }
    for (const v of found) {
      if (taken.has(v.id) && byRange.get(`${v.from}-${v.to}`)?.id === v.id) continue;
      let id = v.id;
      for (let k = 2; taken.has(id); k += 1) id = `${v.id}_${k}`;
      v.id = id;
      taken.add(id);
    }
    const videos = found.map((v) => {
      const o = old.get(v.id);
      if (!o || o.from !== v.from || o.to !== v.to || !sameLayout) return { ...v, plan: { status: 'none' } };
      // a marker's name is typed in Resolve: renaming the marker renames the video
      const kept = { ...v, include: o.include, delivery: o.delivery, name: v.fromMarker ? v.name : o.name, kind: o.kind, talker: o.talker };
      return { ...kept, plan: o.plan && o.plan.status === 'planned' && fs.existsSync(videoFiles(v.id).plan) ? o.plan : { status: 'none' } };
    });
    const codes = notes.filter((n) => n.code && n.code !== 'ATEM').length;
    writeVideos({
      label: s.label, multicam: s.day.multicam, madeAt: Date.now(), lpos: lp, notes: codes, firstCode: first, shootDay, offset,
      slateNotes: notes, slateCodes: reads, active: Boolean(s.videos && s.videos.active), batch: null, videos, joins, marks,
      markerSpans: spans
    });
    emit();
    return snapshot();
  }

  /** The same offset / first code as the last Find videos. */
  function findAgain() {
    const v = s.videos || {};
    return findVideos({ offsetSec: v.offset && v.offset.manual ? v.offset.used : '', firstCode: v.firstCode || '' });
  }

  /** Join videos into one (Jordan 2026-11-11: the slate split one video in three). The join is a
   *  frame range kept with the videos, so Find again keeps it. */
  async function joinVideos(ids = []) {
    if (!s.videos) throw new Error('Find the videos first');
    if (batchLive() || (s.videos.batch && s.videos.batch.status === 'draft')) throw new Error('Discard or finish the batch first');
    const pick = s.videos.videos.filter((v) => ids.includes(v.id));
    if (pick.length < 2) throw new Error('Pick two videos to join');
    let lo = Math.min(...pick.map((v) => v.from));
    let hi = Math.max(...pick.map((v) => v.to));
    const keep = [];
    for (const r of s.videos.joins || []) {                 // overlapping joins become one
      if (r[1] >= lo && r[0] <= hi) { lo = Math.min(lo, r[0]); hi = Math.max(hi, r[1]); } else keep.push(r);
    }
    writeVideos({ ...s.videos, joins: [...keep, [lo, hi]] });
    const first = pick.reduce((a, v) => (v.from < a.from ? v : a));
    await refind();
    // the joined video keeps the name the first one had (typed by hand, or its code)
    const j = s.videos.videos.find((v) => v.joined && v.from <= first.from && v.to >= first.to);
    if (j && first.name && j.name !== first.name) return updateVideo(j.id, { name: first.name });
    return snapshot();
  }

  /** Join / Split: the videos again from the last Find's slate notes, visual slate read and offset
   *  (no LPOS read, no slate file read).
   *  A videos file from before 1.2.153 has no saved notes: Find again as before. */
  function refind() {
    const v = s.videos || {};
    return Array.isArray(v.slateNotes) && v.offset && 'slateCodes' in v ? findVideos({ again: v }) : findAgain();
  }

  /** Undo the join or the In/Out mark a video came from. */
  async function splitVideo(id) {
    if (!s.videos) throw new Error('Find the videos first');
    if (batchLive() || (s.videos.batch && s.videos.batch.status === 'draft')) throw new Error('Discard or finish the batch first');
    const v = s.videos.videos.find((x) => x.id === id);
    if (!v) throw new Error('No such video');
    const off = (r) => !(r[1] >= v.from && r[0] <= v.to);
    const joins = (s.videos.joins || []).filter(off);
    const marks = (s.videos.marks || []).filter(off);
    const markerSpans = (s.videos.markerSpans || []).filter((r) => off([r.from, r.to]));
    writeVideos({ ...s.videos, joins, marks, markerSpans });
    return refind();
  }

  /** Every duration marker on the multicam clip in Resolve → one video each, named by the marker
   *  (2026-12-01: a day with no slate, or recutting one or two sections). The videos are then only
   *  those spans, through Find again too, until the editor goes back to splitting by slate. */
  async function findFromMarkers() {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    if (isNarration(s.day)) throw new Error('Narration splits by chapter');
    if (!s.day || !s.mc) throw new Error('Run Prep first');
    if (s.videos && (batchLive() || (s.videos.batch && s.videos.batch.status === 'draft'))) throw new Error('Discard or finish the batch first');
    const res = await sendWorkerRequest({ cmd: 'ct_marker_spans', name: String(s.mc) }, 'resolve');
    const d = (res && res.data) || {};
    const total = dayFrames(s.day);
    const { first } = tcClock(s.day);
    // frame ids are counted from the clip's start; a timecode-sized number is made relative
    const conv = (n) => (n > total + 1 && n - first >= 0 && n - first <= total + 1 ? n - first : n);
    const spans = (d.spans || []).map((m) => {
      const from = Math.max(0, conv(Math.round(Number(m.frame))));
      return { from, to: Math.min(total, from + Math.round(Number(m.duration))), name: m.name || m.note || '' };
    }).filter((r) => Number.isFinite(r.from) && r.to > r.from);
    if (!spans.length) {
      const seen = (d.seen || []).join('; ');
      throw new Error(`No markers with a length found for ${s.mc}${seen ? ` (${seen})` : ''}`);
    }
    // no LPOS read: the last Find's slate notes if there are any (they only name or flag), else none
    const v = s.videos;
    const again = v && Array.isArray(v.slateNotes) && v.offset && 'slateCodes' in v ? v
      : { lpos: null, slateNotes: [], firstCode: '', offset: { used: 0, auto: 0, manual: false }, slateCodes: null };
    return findVideos({ again, spans });
  }

  /** Back from marker spans to splitting by slate / recordings. */
  function findWithoutMarkers() {
    const v = s.videos || {};
    return findVideos({ offsetSec: v.offset && v.offset.manual ? v.offset.used : '', firstCode: v.firstCode || '', spans: null });
  }

  /** The In/Out marked on the multicam in Resolve becomes one video (a conversation with no
   *  J-codes, say); it stays one video through Find again until removed. */
  async function addMarkedVideo() {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    if (isNarration(s.day)) throw new Error('Narration splits by chapter');
    if (s.videos && (batchLive() || (s.videos.batch && s.videos.batch.status === 'draft'))) throw new Error('Discard or finish the batch first');
    await readMarks();
    const { from, to } = s.marks;
    const marks = [...((s.videos && s.videos.marks) || []).filter((r) => r[1] <= from || r[0] >= to), [from, to]].sort((a, b) => a[0] - b[0]);
    if (s.videos) writeVideos({ ...s.videos, marks });
    if (s.videos) await refind();
    else await findVideos({ marks });
    const v = s.videos.videos.find((x) => x.marked && x.from < to && x.to > from);
    if (!v) {
      writeVideos({ ...s.videos, marks: (s.videos.marks || []).filter((r) => !(r[0] === from && r[1] === to)) });
      await refind();
      throw new Error('No recording inside that In/Out');
    }
    return snapshot();
  }

  /**
   * Read the J-code off the slate angle's footage (cut_through_slate.js): slate_<LABEL>.json, then
   * Find videos again with it. Free by default (local OCR only); frames OCR can't vouch for are
   * counted with a cost estimate, and only go to Claude when the editor confirms (useClaude), Jordan
   * 2026-11-10: nothing goes to Claude without a confirmation step.
   */
  async function readSlate({ useClaude = false } = {}) {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    needRunFolder();
    if (!s.day) throw new Error('Run Prep first');
    const angle = slateAngle();
    if (!angle) throw new Error('Pick the slate angle first');
    const clips = (s.day.picture_clips || []).filter((c) => c.angle === angle && c.path && c.to_sec > c.from_sec);
    if (!clips.length) throw new Error(`No clips found for ${angle} (run Prep again)`);
    const f = files();
    const st0 = settings();
    let known = [];
    const lp = st0.lposProject;
    if (lp && lposClient()) {
      try {
        const data = await lposClient().getSlateNotes(lp.id);
        known = (Array.isArray(data?.notes) ? data.notes : []).map((n) => String(n.code || '').trim()).filter((c) => c && c !== 'ATEM');
      } catch (_) { /* the hint is optional */ }
    }
    if (useClaude && !claudeKey() && !claudeClient) throw new Error('Add a Claude API key in Settings below');
    s.busy = 'Reading the slate';
    canceled = false;
    s.slateRead = { phase: 'Starting', bar: 0, startedAt: Date.now() };
    emit();
    const model = st0.claudeModel || claude.DEFAULT_MODEL;
    let readOk = false;
    try {
      const r = await slateLib.readSlate({ ffmpeg: ffmpegPath || 'ffmpeg', clips, frameSec: s.day.frame_sec[0] / s.day.frame_sec[1],
        // free unless confirmed: OCR only (frames it can't vouch for are counted for the confirm step)
        client: useClaude ? claudeApi() : null, model, knownCodes: known, userBox: slateBox(), signal: useClaude ? claudeSignal() : null,
        onProgress: (p) => { s.slateRead = { ...s.slateRead, ...p }; emit(); },
        onProc: (p) => { child = p; }, isCanceled: () => canceled });
      const cost = claude.costOf(r.model, r.usage);
      claude.logCost({ costsDir: settings().filesDir, outDir: f.dir, label: s.label, step: 'slate', model: r.model, effort: 'low', usage: r.usage, seconds: r.seconds });
      fs.mkdirSync(f.dir, { recursive: true });
      // what Claude would cost for the rest: ~650 input tokens per box crop, ~20 out, the prompt per 8
      const n = r.needsClaude || 0;
      const estimate = r.boxMissing ? null : n ? claude.costOf(model, { input_tokens: 650 * n + 500 * Math.ceil(n / 8), output_tokens: 20 * n }) : 0;
      fs.writeFileSync(f.slate, JSON.stringify({ angle, box: r.box || null, madeAt: Date.now(), model: r.model, cost, seconds: r.seconds, report: r.report,
        byOcr: r.byOcr, byClaude: r.byClaude, needsClaude: n, boxMissing: !!r.boxMissing, estimate, reads: r.reads }, null, 1), 'utf8');
      forgetDisk();
      pushLog('plan', `Slate read: ${r.report}`);
      readOk = true;
    } catch (err) {
      if (err && err.usage) claude.logCost({ costsDir: settings().filesDir, outDir: f.dir, label: s.label, step: 'slate', model, effort: 'low', usage: err.usage });
      throw canceled ? new Error('Slate read canceled') : err;
    } finally {
      s.busy = null;
      s.slateRead = null;
      child = null;
      claudeAbort = null;
      if (!readOk) applyPendingProject();           // failed / canceled: no Find videos follows
      emit();
    }
    // the videos (again), with the codes from the slate (same offset / first code as last time) —
    // also when Find videos was never run, or the read's codes sit unseen in slate_<LABEL>.json
    try {
      if (readJson(f.words)) {
        const v = s.videos;
        const off = v && v.offset && v.offset.manual ? v.offset.used : '';
        try {
          await findVideos({ offsetSec: off, firstCode: (v && v.firstCode) || '' });
        } catch (err) {
          throw new Error(`Slate read, but Find videos failed: ${errMsg(err)}`);
        }
      }
    } finally {
      applyPendingProject();                         // Resolve switched projects while this ran
    }
    return snapshot();
  }

  /** Create multicam: name its timelines from the slate. No projectId = one per recording, unnamed. */
  async function nameMulticamTimelines({ day, label, projectId, firstCode } = {}) {
    if (!day) throw new Error('No multicam details');
    let notes = [];
    if (projectId) {
      const c = lposClient();
      if (!c) throw new Error('LPOS not connected');
      const data = await c.getSlateNotes(projectId);
      notes = Array.isArray(data?.notes) ? data.notes : [];
    }
    const first = projectId ? String(firstCode || '').trim() : '';
    if (first) {
      notes = videosLib.notesFrom(day, notes, first);
      if (!notes) throw new Error(`${first} isn't on this slate`);
    }
    return { timelines: videosLib.spanTimelines({ day, notes, offsetSec: videosLib.slateOffset(day, notes).offsetSec, label }) };
  }

  function updateVideo(id, patch = {}) {
    if (!s.videos) throw new Error('Find the videos first');
    if (batchLive() || (s.videos.batch && s.videos.batch.status === 'draft')) throw new Error('Discard or finish the batch first');
    const videos = s.videos.videos.map((v) => {
      if (v.id !== id) return v;
      const next = { ...v };
      if (patch.include !== undefined) next.include = Boolean(patch.include);
      if (patch.name !== undefined) next.name = videosLib.cleanName(patch.name) || v.name;
      if (patch.delivery !== undefined && claude.DELIVERY[patch.delivery] && patch.delivery !== 'narration' && v.kind !== 'narration') {
        next.delivery = patch.delivery;
        next.kind = patch.delivery === 'convo' ? 'convo' : 'solo';
        if (next.kind === 'solo' && !next.talker) next.talker = (readJson(files().words)?.mics || [])[0] || null;
      }
      return next;
    });
    writeVideos({ ...s.videos, videos });
    emit();
    return snapshot();
  }

  /** The editor brief for a plan kind. */
  function briefFor(kind) {
    return kind === 'convo' ? 'conversation.md' : kind === 'narration' ? 'narration.md' : 'solo.md';
  }

  /**
   * Narration: read the manuscript (.docx / .txt / .md, on this machine), split it at its chapter
   * headings, save it in the run folder, and find each chapter in the transcript → one "video" per
   * chapter (planned and built one by one, like Videos). No file = drop the manuscript: one part
   * per spoken slide cue when the read has them ("Slide 12, titled …"), else one part.
   */
  async function setManuscript({ file, replan = false } = {}) {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    needRunFolder();
    if (!isNarration(s.day)) throw new Error('A manuscript is for narration: pick an audio timeline and run Prep');
    const f = files();
    if (!fs.existsSync(f.words)) throw new Error('Run Transcribe first');
    const b = s.videos && s.videos.batch;
    // replan (a background run started over): a batch that was only priced is dropped
    if (batchLive() || (b && b.status === 'draft' && !replan)) throw new Error('Discard or finish the batch first');
    if (b && b.id && b.status === 'ended' && !b.collected) throw new Error('The last batch has ended: Collect it first');
    let chapters = [{ title: s.label, text: '' }];
    if (file) {
      const text = narrationLib.readManuscript(String(file));
      chapters = narrationLib.splitChapters(text);
      const words = text.split(/\s+/).filter(Boolean).length;
      fs.writeFileSync(f.manuscript, JSON.stringify({ file: path.basename(String(file)), words, chapters }, null, 1), 'utf8');
    } else if (fs.existsSync(f.manuscript)) {
      fs.rmSync(f.manuscript, { force: true });
    }
    findChapters();
    refreshFiles();
    emit();
    return snapshot();
  }

  /** The chapters (from the saved manuscript) found in the transcript → videos_<LABEL>.json. A
   *  chapter whose range didn't move keeps its plan. */
  function findChapters() {
    const f = files();
    const words = readJson(f.words);
    if (!words) throw new Error('Run Transcribe first');
    const ms = readJson(f.manuscript);
    const chapters = ms && ms.chapters && ms.chapters.length ? ms.chapters : [{ title: s.label, text: '' }];
    const tcLabel = (fr) => frameToTc(fr, s.day);
    // no manuscript: one chapter per spoken slide cue ("Slide 12, titled …"), else one part
    const found = (!ms && narrationLib.findSlides({ day: s.day, words, label: s.label, tcLabel })) ||
      narrationLib.findChapters({ day: s.day, words, chapters, label: s.label, tcLabel });
    const old = new Map(((s.videos && s.videos.videos) || []).map((v) => [v.id, v]));
    const sameLayout = true;
    const videos = found.map((v) => {
      const o = old.get(v.id);
      if (!o || o.from !== v.from || o.to !== v.to || !sameLayout) return { ...v, plan: { status: 'none' } };
      return { ...v, include: o.include, name: o.name,
        plan: o.plan && o.plan.status === 'planned' && fs.existsSync(videoFiles(v.id).plan) ? o.plan : { status: 'none' } };
    });
    writeVideos({ label: s.label, multicam: s.day.multicam, madeAt: Date.now(), narration: true, lpos: null, notes: 0, firstCode: '',
      offset: null, active: Boolean(s.videos && s.videos.active), batch: null, videos, joins: [] });
  }

  /** The options every video's edit shares (roles, direction) + this video's own. */
  function videoArgs(v, { roles: R, defaultDelivery }) {
    const st0 = settings();
    const f = files();
    const kind = v.kind === 'narration' || isNarration(s.day) ? 'narration' : v.kind === 'convo' ? 'convo' : 'solo';
    const delivery = kind === 'narration' ? 'narration' : claude.DELIVERY[v.delivery] && v.delivery !== 'narration' ? v.delivery : kind === 'convo' ? 'convo'
      : (claude.DELIVERY[defaultDelivery] && !['convo', 'narration'].includes(defaultDelivery) ? defaultDelivery : 'scripted');
    const vf = videoFiles(v.id);
    return {
      label: vf.tag, wordsPath: f.words, dayPath: f.day, outDir: f.dir, costsDir: st0.filesDir,
      promptPath: path.join(st0.pipelineDir, 'editor_briefs', briefFor(kind)),
      manuscript: kind === 'narration' ? narrationLib.sliceText(readJson(f.manuscript), v.chapters || null) : '',
      start: v.from, end: v.to, model: st0.claudeModel, effort: st0.claudeEffort, energy: st0.energyHints, sliderMoving: Boolean(st0.sliderMotion && fs.existsSync(f.motion)), noCut: planRules(), delivery,
      talker: kind !== 'convo' ? v.talker || null : null,
      roles: { wide: R.wide || undefined, punch: R.punch || undefined, extra: R.extra, slider: R.slider, side: R.side, other: R.other, skip: R.skip,
        sliderShows: R.sliderShows },
      direction: direction(), kind, minutes: v.minutes
    };
  }

  function setVideoPlan(id, plan) {
    const videos = s.videos.videos.map((v) => (v.id === id ? { ...v, plan: { ...plan, at: Date.now() } } : v));
    writeVideos({ ...s.videos, videos });
  }

  /** Claude's edit for one video is in (removals file written): place the cuts, second pass. */
  /** The placer's options for one video, as Plan places it (round 2 places it again with the same). */
  function placeOpts(v, args, removalsFile, R) {
    const vf = videoFiles(v.id);
    const extras = [...new Set([...R.slider, ...R.side, ...R.other])].filter((x) => x !== R.punch && x !== R.wide);
    return { files: files(), planFile: vf.plan, reviewFile: vf.review, start: v.from, end: v.to, wide: R.wide, punch: R.punch || null,
      extra: extras, skip: R.skip, roles: R, cuts: (v.gaps || []).map(([a, b]) => `${a}-${b}`), talker: args.talker,
      levelsFile: files().levels, removalsFile, motionFile: settings().sliderMotion && fs.existsSync(files().motion) ? files().motion : null,
      nocut: planRules() };
  }

  async function placeVideo(v, args, removalsFile, R) {
    const vf = videoFiles(v.id);
    const o = placeOpts(v, args, removalsFile, R);
    const started = Date.now();
    const before = stampOf(videoFiles(v.id).plan);            // the file's own clock (the NAS's), not this machine's
    const res = await runPlanner(o);
    let error = res.error;
    if (!error && res.code !== 0) error = exitError('plan', PLACER, res.code);
    if (!error && !wroteSince(vf.plan, before, started)) error = `${path.basename(vf.plan)} was not written`;
    if (!error) error = await secondPass(o, args.kind);
    return { error, summary: error ? null : planSummary(readJson(vf.plan)) };
  }

  /** Shared start of a videos Plan: roles + direction saved, Claude key, videos chosen. */
  function videosPlanSetup({ ids, roles: roleMap, sliderShows: showsMap, direction: note }) {
    if (!s.day) throw new Error('Run Prep first');
    if (!fs.existsSync(files().words)) throw new Error('Run Transcribe first');
    if (!s.videos || !s.videos.videos.length) throw new Error('Find the videos first');
    if (batchLive()) throw new Error(queuedHere());
    if (!claudeKey() && !claudeClient) throw new Error('Add a Claude API key in Settings below');
    if (note !== undefined) {
      const p = (getPrefs() || {}).cutThrough || {};
      setPrefs({ cutThrough: { ...p, directions: { ...(p.directions || {}), [s.label]: String(note).trim().slice(0, 4000) } } });
    }
    if (roleMap && typeof roleMap === 'object') saveAngleRoles(roleMap);
    saveSliderShows(showsMap);
    const want = ids && ids.length ? new Set(ids) : null;
    const list = s.videos.videos.filter((v) => (want ? want.has(v.id) : v.include));
    if (!list.length) throw new Error('No videos ticked');
    return { list, R: planRoles() };
  }

  function claudeApi() {
    return claudeClient || claude.makeClient(claudeKey());
  }

  /** Plan the ticked videos now, one Claude call after another (ids: just those, e.g. a re-send). */
  async function planVideos({ ids, roles, sliderShows: shows, direction: note, delivery } = {}) {
    const { list, R } = videosPlanSetup({ ids, roles, sliderShows: shows, direction: note });
    await assertNoQueuedBatch();
    const st = begin('plan');
    st.progress = { phase: 'Getting ready', phaseAt: Date.now(), bar: null };
    emit();
    const f = files();
    const st0 = settings();
    const prepErr = await ensureAudioPrep(st, f, st0);
    if (canceled || prepErr) {
      finish('plan', { error: canceled ? null : prepErr, report: st.log.slice(), reportFile: saveLog('plan') });
      return snapshot();
    }
    writeVideos({ ...s.videos, active: true });
    const results = [];
    for (const [k, v] of list.entries()) {
      st.progress = { phase: `${v.name} · Claude is reading the transcript`, phaseAt: Date.now(), bar: Math.round((k / list.length) * 100) };
      emit();
      pushLog('plan', `── ${v.name} (${v.fromTc}–${v.toTc}, ${v.kind === 'convo' ? 'conversation' : v.kind === 'narration' ? 'narration' : 'solo'}) ──`);
      const args = videoArgs(v, { roles: R, defaultDelivery: delivery });
      let error = null;
      let summary = null;
      let cost = null;
      try {
        const out = await claude.planWithClaude({ ...args, apiKey: claudeKey(), client: claudeClient, signal: claudeSignal(),
          log: (line) => { pushLog('plan', line); emit(); },
          onEvent: (ev) => {
            if (ev.type === 'writing' && !String(st.progress.phase).endsWith('writing the edit')) {
              st.progress = { ...st.progress, phase: `${v.name} · Claude is writing the edit`, phaseAt: Date.now() };
              emit();
            }
          } });
        out.lines.forEach((line) => pushLog('plan', line));
        cost = out.cost;
        st.progress = { ...st.progress, phase: `${v.name} · placing the cuts`, phaseAt: Date.now() };
        emit();
        ({ error, summary } = await placeVideo(v, args, out.removalsFile, R));
      } catch (err) {
        error = `Claude: ${err instanceof Error ? err.message : errMsg(err)}`;
      } finally {
        claudeAbort = null;
      }
      if (canceled) {                                  // stop here; this video keeps the plan it had
        pushLog('plan', `Canceled at ${v.name}`);
        break;
      }
      if (error) pushLog('plan', `✗ ${v.name}: ${error}`);
      setVideoPlan(v.id, error ? { status: 'failed', error, via: 'now' } : { status: 'planned', via: 'now', cost, summary });
      results.push({ v, error });
    }
    const failed = results.filter((r) => r.error);
    pushLog('plan', `Planned ${results.length - failed.length} of ${results.length} video(s)${failed.length ? `; failed: ${failed.map((r) => r.v.name).join(', ')}` : ''}`);
    finish('plan', { error: !canceled && failed.length === results.length ? `No video was planned (${failed[0] ? failed[0].error : 'nothing ran'})` : null,
      report: st.log.slice(), reportFile: saveLog('plan'), data: videosSummary() });
    return snapshot();
  }

  function videosSummary() {
    const vids = (s.videos && s.videos.videos) || [];
    const by = (k) => vids.filter((v) => v.include && v.plan && v.plan.status === k).length;
    return { videos: vids.filter((v) => v.include).length, planned: by('planned'), failed: by('failed'), queued: by('queued') };
  }

  /** Output tokens per input token on this machine's earlier edits (cut_through_costs.csv), for the estimate. */
  function outputRatio() {
    let rows = [];
    try { rows = estimateLib.parseCsv(fs.readFileSync(path.join(settings().filesDir, 'cut_through_costs.csv'), 'utf8')); } catch (_) { /* no runs yet */ }
    // a row cut short before output_tokens reads as '' here: skip it (Number('') would be 0)
    const ratios = rows.filter((r) => /plan$/.test(r.step) && Number(r.input_tokens) > 0 && r.output_tokens !== '')
      .map((r) => Number(r.output_tokens) / Number(r.input_tokens)).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
    return ratios.length >= 3 ? ratios[Math.floor(ratios.length / 2)] : 1;
  }

  /**
   * Batch, step 1: prepare every ticked video's request and price it (token count; output from
   * earlier runs). Nothing is sent: the page shows the list and the estimate → Submit or Discard.
   */
  async function prepareBatch({ ids, roles, sliderShows: shows, direction: note, delivery } = {}) {
    const { list, R } = videosPlanSetup({ ids, roles, sliderShows: shows, direction: note });
    await assertNoQueuedBatch();
    const st = begin('plan');
    return inStep('plan', st, async () => {
      st.progress = { phase: 'Getting ready', phaseAt: Date.now(), bar: null };
      emit();
      const f = files();
      const st0 = settings();
      const prepErr = await ensureAudioPrep(st, f, st0);
      if (canceled || prepErr) {
        finish('plan', { error: canceled ? null : prepErr, report: st.log.slice(), reportFile: saveLog('plan') });
        return snapshot();
      }
      const api = claudeApi();
      const ratio = outputRatio();
      const requests = [];
      const items = {};
      const skipped = [];
      for (const [k, v] of list.entries()) {
        st.progress = { phase: `Pricing ${v.name}`, phaseAt: Date.now(), bar: Math.round((k / list.length) * 100) };
        emit();
        const args = videoArgs(v, { roles: R, defaultDelivery: delivery });
        let ctx;
        try {
          ctx = claude.preparePlan(args);
        } catch (err) {
          skipped.push(`${v.name}: ${err.message}`);
          continue;
        }
        // a long narration read, or a camera video over the one-pass limit, goes as several parts (one request each, `<id>__p<n>`), joined on collect
        let input = 0;
        for (const p of ctx.parts) {
          let n = null;
          try {
            const counted = await api.messages.countTokens({ model: p.params.model, system: p.params.system, messages: p.params.messages });
            n = counted && Number(counted.input_tokens);
          } catch (_) { /* estimate below */ }
          if (!Number.isFinite(n) || n <= 0) n = Math.round((ctx.system.length + p.params.messages[0].content.length) / 3.5);
          input += n;
        }
        const output = Math.round(input * ratio);
        const usd = claude.costOf(ctx.model, { input_tokens: input, output_tokens: output }, 0.5);
        const { label: _l, wordsPath: _w, dayPath: _d, outDir: _o, costsDir: _c, promptPath: _p, ...keep } = args;
        if (ctx.parts.length > 1) ctx.parts.forEach((p, k) => requests.push({ custom_id: `${v.id}__p${k + 1}`, params: p.params }));
        else requests.push({ custom_id: v.id, params: ctx.params });
        items[v.id] = { name: v.name, input, output, usd, args: keep, ...(ctx.parts.length > 1 ? { parts: ctx.parts.length } : {}) };
      }
      if (!requests.length) {
        finish('plan', { error: `Nothing to send: ${skipped.join('; ')}`, report: st.log.slice() });
        return snapshot();
      }
      // the requests quote client words: they stay in the run folder until sent
      fs.writeFileSync(f.batchDraft, JSON.stringify({ requests }), 'utf8');
      const total = Object.values(items).reduce((t, x) => t + x.usd, 0);
      // videos that already have a plan go again only if the editor means it: the draft says so
      const replans = list.filter((v) => items[v.id] && v.plan && v.plan.status === 'planned').map((v) => v.name);
      writeVideos({ ...s.videos, batch: { status: 'draft', preparedAt: Date.now(), model: st0.claudeModel, effort: st0.claudeEffort,
        items, skipped, replans, estimate: Math.round(total * 100) / 100, liveEstimate: Math.round(total * 200) / 100 } });
      pushLog('plan', `Batch ready: ${requests.length} video(s), about $${total.toFixed(2)} at the batch price` +
        (skipped.length ? `; left out: ${skipped.join('; ')}` : '') + '. Submit or discard.');
      finish('plan', { report: st.log.slice(), data: videosSummary() });
      return snapshot();
    });
  }

  /** Batch a section set by the Resolve In/Out (2026-12-08): the In/Out becomes one marked video
   *  (as Add from In/Out), carries the section's delivery, and goes into a one-video batch draft. */
  async function prepareMarkedBatch({ roles, sliderShows: shows, direction: note, delivery } = {}) {
    await addMarkedVideo();
    const { from, to } = s.marks;
    const v = s.videos.videos.find((x) => x.marked && x.from < to && x.to > from);
    if (!v) throw new Error('No recording inside that In/Out');
    // plan it as the live section Plan would: the day's kind (solo / conversation) and the section's delivery
    const kind = planKind(s.day) === 'convo' ? 'convo' : 'solo';
    const dlv = claude.DELIVERY[delivery] && !['narration'].includes(delivery) && !(kind === 'solo' && delivery === 'convo') ? delivery : null;
    const talker = kind === 'solo' ? v.talker || (readJson(files().words)?.mics || [])[0] || null : null;
    writeVideos({ ...s.videos, videos: s.videos.videos.map((x) => (x.id === v.id
      ? { ...x, include: true, kind, ...(dlv ? { delivery: dlv } : {}), ...(kind === 'solo' ? { talker } : {}) } : x)) });
    return prepareBatch({ ids: [v.id], roles, sliderShows: shows, direction: note, delivery });
  }

  function discardBatch() {
    if (!s.videos || !s.videos.batch || s.videos.batch.status !== 'draft') throw new Error('No batch waiting to be sent');
    try { fs.rmSync(files().batchDraft, { force: true }); } catch (_) { /* gone */ }
    writeVideos({ ...s.videos, batch: null });
    emit();
    return snapshot();
  }

  /** Batch, step 2: send it. The id is saved with the videos, so a restart keeps track of it. */
  async function submitBatch() {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    if (s.sending) throw new Error('The batch is already being sent');
    const b = s.videos && s.videos.batch;
    if (!b || b.status !== 'draft') {
      if (b && BATCH_LIVE.includes(b.status)) throw new Error(`This batch is already in the queue (sent ${whenText(b.submittedAt)})`);
      throw new Error('Prepare a batch first');
    }
    const draft = readJson(files().batchDraft);
    if (!draft || !Array.isArray(draft.requests) || !draft.requests.length) throw new Error('The prepared batch is missing — prepare it again');
    s.sending = true;
    emit();
    let created;
    try {
      await assertNoQueuedBatch();
      created = await claudeApi().messages.batches.create({ requests: draft.requests });
    } finally {
      s.sending = false;
      emit();
    }
    try { fs.rmSync(files().batchDraft, { force: true }); } catch (_) { /* sent */ }
    const videos = s.videos.videos.map((v) => (b.items[v.id] ? { ...v, plan: { status: 'queued', via: 'batch', at: Date.now() } } : v));
    writeVideos({ ...s.videos, active: true, videos, batch: { ...b, status: created.processing_status || 'in_progress', id: created.id,
      submittedAt: Date.now(), createdAt: created.created_at ? Date.parse(created.created_at) : null,
      counts: created.request_counts || null, endedAt: null, collected: false } });
    pushLog('plan', `Batch sent: ${created.id} (${Object.keys(b.items).length} video(s)${draft.requests.length > Object.keys(b.items).length ? `, ${draft.requests.length} requests` : ''})`);
    pollBatch();
    emit();
    return snapshot();
  }

  /** Status from Anthropic; an ended batch is collected straight away when nothing else runs. */
  async function refreshBatch() {
    const b = s.videos && s.videos.batch;
    if (!b || !b.id || inRun()) return snapshot();
    const label = s.label;
    const got = await claudeApi().messages.batches.retrieve(b.id);
    if (s.label !== label || !s.videos || !s.videos.batch || s.videos.batch.id !== b.id) return snapshot();   // switched away meanwhile
    writeVideos({ ...s.videos, batch: { ...s.videos.batch, status: got.processing_status, counts: got.request_counts || null,
      createdAt: got.created_at ? Date.parse(got.created_at) : (s.videos.batch.createdAt || null),
      endedAt: got.ended_at ? Date.parse(got.ended_at) : null, checkedAt: Date.now() } });
    if (got.processing_status === 'ended' && !s.videos.batch.collected && !s.busy) await collectBatch();
    pollBatch();
    emit();
    return snapshot();
  }

  async function cancelBatch() {
    const b = s.videos && s.videos.batch;
    if (!b || !b.id || !BATCH_LIVE.includes(b.status)) throw new Error('No batch running');
    await claudeApi().messages.batches.cancel(b.id);
    return refreshBatch();
  }

  /** Batch, step 3: read every answer back and place its cuts (same as a live edit, at half price). */
  /** retry: the batch was collected but some videos came out failed: read Claude's saved answers
   *  again for those only (nothing re-billed or re-logged; answers stay at Anthropic for 29 days). */
  async function collectBatch({ retry = false } = {}) {
    const b = s.videos && s.videos.batch;
    if (!b || !b.id) throw new Error('No batch to collect');
    if (retry && !b.collected) throw new Error('This batch was never collected: Collect it first');
    const st = begin('plan');
    return inStep('plan', st, async () => {
      st.progress = { phase: 'Reading the batch results', phaseAt: Date.now(), bar: null };
      emit();
      const R = planRoles();
      const f = files();
      const st0 = settings();
      const got = {};
      try {
        for await (const r of await claudeApi().messages.batches.results(b.id)) got[r.custom_id] = r.result;
      } catch (err) {
        writeVideos({ ...s.videos, batch: { ...s.videos.batch, collectError: errMsg(err) } });
        finish('plan', { error: `Couldn't read the batch results: ${errMsg(err)}`, report: st.log.slice() });
        return snapshot();
      }
      const ids = Object.keys(b.items || {});
      let n = 0;
      let spent = 0;
      for (const [k, id] of ids.entries()) {
        const v = s.videos.videos.find((x) => x.id === id);
        const item = b.items[id];
        if (!v) continue;
        if (retry && v.plan && v.plan.status === 'planned') continue;
        st.progress = { phase: `${v.name} · placing the cuts`, phaseAt: Date.now(), bar: Math.round((k / ids.length) * 100) };
        emit();
        pushLog('plan', `── ${v.name} ──`);
        const nParts = item.parts || 1;
        const keys = nParts > 1 ? Array.from({ length: nParts }, (_, k) => `${id}__p${k + 1}`) : [id];
        const resultError = (result, k) => {
          const where = nParts > 1 ? `part ${k + 1} of ${nParts}: ` : '';
          if (!result) return `${where}No answer in the batch`;
          if (result.type === 'errored') return `${where}Batch error: ${result.error?.error?.message || result.error?.type || 'unknown'}`;
          if (result.type === 'canceled') return `${where}Canceled before it ran`;
          if (result.type === 'expired') return `${where}Expired (not run within 24 h)`;
          return null;
        };
        let error = keys.map((key, k) => resultError(got[key], k)).find(Boolean) || null;
        let summary = null;
        let cost = null;
        const args = { ...item.args, label: videoFiles(id).tag, wordsPath: f.words, dayPath: f.day, outDir: f.dir, costsDir: st0.filesDir,
          promptPath: path.join(st0.pipelineDir, 'editor_briefs', briefFor(item.args.kind)) };
        // every answer that came back is billed: read and log each, even when another part failed
        const answers = [];
        let readErr = null;
        keys.forEach((key, k) => {
          const result = got[key];
          if (!result || result.type !== 'succeeded') return;
          const minutes = nParts > 1 ? null : (item.args.minutes || v.minutes);
          try {
            const res = claude.readMessage(result.message, b.model);
            if (!retry) claude.logCost({ costsDir: st0.filesDir, outDir: f.dir, label: args.label, step: 'batch_plan', model: res.model, effort: args.effort, usage: res.usage, factor: 0.5,
              minutes, kind: item.args.kind });
            const c = claude.costOf(res.model, res.usage, 0.5);
            cost = (cost || 0) + c;
            if (!retry) spent += c;
            answers[k] = res;
          } catch (err) {
            if (err.usage && !retry) {
              const c = claude.costOf(err.model || b.model, err.usage, 0.5);
              claude.logCost({ costsDir: st0.filesDir, outDir: f.dir, label: args.label, step: 'batch_plan_failed', model: err.model || b.model, effort: args.effort, usage: err.usage, factor: 0.5,
                minutes, kind: item.args.kind });
              spent += c;
              err.message += ` (billed $${c})`;
            }
            readErr = readErr || `Claude: ${nParts > 1 ? `part ${k + 1} of ${nParts}: ` : ''}${err.message}`;
          }
        });
        error = error || readErr;
        if (!error) {
          try {
            const ctx = claude.preparePlan(args);
            if (ctx.parts.length !== nParts) throw new Error(`the recording now splits into ${ctx.parts.length} part(s), the batch sent ${nParts} — plan it again`);
            const res = nParts > 1 ? claude.mergeParts(ctx, answers) : answers[0];
            const out = claude.finishPlan(ctx, res, { outDir: f.dir, factor: 0.5, via: nParts > 1 ? `batch, ${nParts} parts` : 'batch' });
            out.lines.forEach((line) => pushLog('plan', line));
            ({ error, summary } = await placeVideo(v, args, out.removalsFile, R));
          } catch (err) {
            error = `Claude: ${err.message}`;
          }
        }
        if (error) pushLog('plan', `✗ ${v.name}: ${error}`);
        else n += 1;
        setVideoPlan(id, error ? { status: 'failed', error, via: 'batch' } : { status: 'planned', via: 'batch', cost, summary });
      }
      const total = retry ? (b.spent || 0) : Math.round(spent * 1000) / 1000;
      writeVideos({ ...s.videos, active: true, batch: { ...s.videos.batch, collected: true, collectError: null, collectedAt: Date.now(), spent: total } });
      pushLog('plan', retry ? `Batch collected again: ${n} more video(s) planned, nothing re-billed`
        : `Batch collected: ${n} of ${ids.length} video(s) planned, $${spent.toFixed(2)}`);
      finish('plan', { error: n ? null : 'No video in the batch was planned', report: st.log.slice(), reportFile: saveLog('plan'), data: videosSummary() });
      return snapshot();
    });
  }

  // An unfinished batch is checked every minute while EditPanel runs (and once when its label opens).
  let batchTimer = null;
  function pollBatch() {
    if (background) return;
    if (batchLive() && !batchTimer && (claudeKey() || claudeClient)) {
      batchTimer = setInterval(() => { refreshBatch().catch(() => {}); }, BATCH_POLL_MS);
      if (batchTimer.unref) batchTimer.unref();
    } else if (!batchLive() && batchTimer) {
      clearInterval(batchTimer);
      batchTimer = null;
    }
  }

  /** Accept <run folder>/<LABEL>_plan.json as-is (solo days, hand-made plans). */
  function useExistingPlan() {
    if (s.busy) throw new Error(`${s.busy} is still running`);
    const f = files();
    const plan = readJson(f.plan);
    if (!plan) throw new Error(`No readable ${s.label}_plan.json in ${f.dir}`);
    const t = mtime(f.plan);
    s.steps.plan = { ...emptyStep(), status: 'done', earlier: true, startedAt: null, finishedAt: t,
      report: [`Using ${f.plan}`], reportFile: f.plan, data: planSummary(plan) };
    // Build follows this plan, not the per-video plans
    if (s.videos && s.videos.active) writeVideos({ ...s.videos, active: false });
    refreshFiles();
    emit();
    return snapshot();
  }

  function planSummary(plan) {
    if (!plan) return null;
    const video = Array.isArray(plan.video) ? plan.video : [];
    const counts = {};
    video.forEach((v) => { counts[v.angle] = (counts[v.angle] || 0) + 1; });
    const keptFrames = video.reduce((a, v) => a + Math.max(0, (v.out || 0) - (v.in || 0)), 0);
    return {
      multicam: plan.multicam || null,
      pieces: video.length,
      removals: Array.isArray(plan.removals) ? plan.removals.length : 0,
      keptMin: plan.fps ? keptFrames / plan.fps / 60 : null,
      angles: counts,
      mics: plan.mics ? Object.keys(plan.mics) : [],
      micAngles: plan.mic_angles || null,
      note: plan.note || null
    };
  }

  // Restore the last selection so a reopened app lands on the same day.
  const last = (getPrefs() || {}).cutThrough || {};
  if (last.lastLabel && !background) {
    s.project = last.lastProject || null;
    show(last.lastMc, last.lastLabel, last.lastSource);
  }

  if (background) {
    // the run's own engine: the steps, and what the page shows of the one going now (no logs)
    return {
      snapshot, select, runPrep, runTranscribe, readSlate, findVideos, setManuscript, planVideos, cancel,
      prepareBatch, submitBatch, refreshBatch, dashboardLabel,
      busy: () => s.busy,
      useProject: (name) => { if (name && s.project !== name) { s.project = name; show(null, ''); } },
      reset: () => { if (!s.busy) { s.project = null; show(null, ''); } },
      live: () => ({ label: s.label, project: s.project, busy: s.busy, slateRead: s.slateRead || null, estimate: costEstimate(),
        steps: Object.fromEntries(STEP_KEYS.map((k) => {
          const { status, startedAt, finishedAt, progress, error } = s.steps[k];
          return [k, { status, startedAt, finishedAt, progress, error }];
        })) })
    };
  }

  queue = createQueue({
    eng: {
      snapshot, select, runPrep, runTranscribe, readSlate, findVideos, cancel,
      busy: () => s.busy,
      project: () => s.project,
      resolveProject: () => pendingProject || s.project,
      holdProject: (on) => { projectHeld = Boolean(on); if (!on) applyPendingProject(); },
      defaultLabel, sanitizeLabel
    },
    getPrefs, setPrefs, emit, onEnded: onQueueEnded
  });

  // The background run has its own copy of the engine (Jordan 2026-12-15: build planned shoots while the
  // others run). It never touches Resolve: Prep from a folder, Transcribe, Find videos and Plan don't need it.
  bg = createCutThrough({ ...opts, background: { emit, watchQueue, gpus: () => s.setup.gpus } });
  headless = createHeadless({
    eng: {
      ...bg, ingestState,
      holdProject: () => {},                         // the page's project follows Resolve all along
      restoreProject: () => bg.reset(),
      // what the page's engine is working on: the run leaves that shoot alone
      lockedBy: (it) => (buildAll && buildAll.labels.includes(it.label) ? 'Build'
        : s.busy && s.label === it.label && s.project === it.project ? s.busy : null),
      building: () => Boolean(buildAll) || s.busy === 'build',
      hasRunFolder: (name) => {
        const p = (getPrefs() || {}).cutThrough || {};
        const dir = (p.runFolders || {})[name];
        return Boolean(dir && fs.existsSync(dir));
      },
      runFolderOf: (name) => (((getPrefs() || {}).cutThrough || {}).runFolders || {})[name] || null,
      runDirOf: (it) => {
        const dir = (((getPrefs() || {}).cutThrough || {}).runFolders || {})[it.project];
        return dir ? path.join(dir, folderName(it.project), it.label) : null;
      },
      saveHeadless, sanitizeLabel
    },
    getPrefs, setPrefs, emit, onEnded: onHeadlessEnded,
    onShoot: (it, more) => {
      // the page has this shoot open: read what the run wrote
      if (s.label === it.label && s.project === it.project && !s.busy && !buildAll) { forgetDisk(); show(s.mc, s.label, s.source); }
      if (onShootDone) onShootDone({ label: it.label, status: it.status, estimate: (it.result || {}).estimate, error: it.error, more });
    }
  });

  // batches that ended while EditPanel was closed are announced shortly after it opens
  watchQueue();
  if (watchTimer) {
    const first = setTimeout(() => { checkQueue().catch(() => {}); }, 15 * 1000);
    if (first.unref) first.unref();
  }

  /** The page's select / step buttons wait while the queue runs (it switches labels itself), and for a
   *  shoot the background run still has. Everything else goes on beside that run. */
  function notWhileQueued(fn) {
    return (...args) => {
      if (queue && queue.isRunning()) throw new Error('The queue is running — stop it first');
      if (inRun()) throw new Error(`${s.label} is in the background run — wait for it, or stop the run`);
      return fn(...args);
    };
  }
  function pageSelect(a) {
    if (queue && queue.isRunning()) throw new Error('The queue is running — stop it first');
    if (buildAll) throw new Error('Build is still running');
    if (inRun(a && a.label ? sanitizeLabel(a.label) : '')) throw new Error(`${a.label} is in the background run — wait for it, or stop the run`);
    return select(a);
  }
  /** Run folders are copied: nothing else may be writing in them. */
  function pageRunFolder(a) {
    if (headless.isRunning()) throw new Error('A background run is going — stop it first');
    return notWhileQueued(setRunFolder)(a);
  }

  /** The few fields LPOS /editing shows (sent with the heartbeat): the label's main phases, what's
   *  running now and how far. Null until a label is picked and a step has run. */
  /** The multicam queue for /editing: how much of the whole queue is done. Null when there's no
   *  queue worth showing (empty, or finished more than 12 hours ago with nothing left to look at). */
  /** Something is driving Resolve: a step or the queue (the background run never does). The /editing project read waits. */
  function isBusy() {
    return Boolean(s.busy) || Boolean(queue && queue.state() && queue.state().running);
  }

  /** /editing Cut ring: multicams in this Resolve project whose run got through Check
   *  (check_<label>.json is written only when Check succeeds). Names come from day_<label>.json. */
  function cutMulticams(project) {
    if (!project) return [];
    const p = (getPrefs() || {}).cutThrough || {};
    const base = (p.runFolders || {})[project] || p.filesDir || filesDir;
    const dir = path.join(base, folderName(project));
    let labels = [];
    try { labels = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return []; }
    const out = new Set();
    for (const label of labels) {
      if (!fs.existsSync(path.join(dir, label, `check_${label}.json`))) continue;
      const day = readJson(path.join(dir, label, `day_${label}.json`)) || {};
      const words = day.multicam ? null : readJson(path.join(dir, label, `words_${label}.json`)) || {};
      const name = day.multicam || (words && words.multicam);
      if (name) out.add(String(name));
    }
    return [...out];
  }

  function dashboardQueue() {
    const qs = queue ? queue.state() : null;
    const items = (qs && qs.items) || [];
    if (!items.length) return null;
    const unsettled = items.some((it) => ['stopped', 'failed', 'queued', 'waiting', 'running'].includes(it.status));
    const recent = qs.endedAt && Date.now() - qs.endedAt < 12 * 60 * 60 * 1000;
    if (!qs.running && !unsettled && !recent) return null;
    const QUEUE_PHASES = ['prep', 'transcribe', 'videos'];
    const stepsDone = items.reduce((t, it) => t + (it.status === 'ready' ? QUEUE_PHASES.length
      : QUEUE_PHASES.filter((ph) => it.done && it.done[ph]).length), 0);
    const cur = qs.current ? items.findIndex((it) => it.label === qs.current.label) : -1;
    return {
      running: Boolean(qs.running),
      total: items.length,
      ready: items.filter((it) => it.status === 'ready').length,
      failed: items.filter((it) => it.status === 'failed').length,
      stepsDone,
      stepsTotal: items.length * QUEUE_PHASES.length,
      current: qs.current ? { label: qs.current.label, phase: qs.current.phase, index: cur + 1 } : null,
      error: qs.error ? String(qs.error).slice(0, 160) : null,
    };
  }

  function dashboardState() {
    const q = dashboardQueue();
    // Build (or a step) first; else the background run's shoot
    const one = (!s.busy && headless && headless.isRunning() && bg.dashboardLabel()) || dashboardLabel();
    if (!one && !q) return null;
    return { ...(one || { label: q.current ? q.current.label : '', phase: q.current ? q.current.phase : 'prep', status: q.running ? 'running' : 'pending', pct: null, text: null, steps: {} }), queue: q };
  }

  function dashboardLabel() {
    if (!s.label) return null;
    const phases = ['prep', 'transcribe', 'plan', 'build', 'check'];
    const current = s.busy && s.steps[s.busy] ? s.busy : [...phases].reverse().find((k) => s.steps[k].status !== 'pending');
    if (!current) return null;
    const st = s.steps[current];
    const p = st.progress || {};
    const running = s.busy === current;
    const pct = !running ? null : Number.isFinite(p.overall) ? p.overall : Number.isFinite(p.bar) ? p.bar : null;
    return {
      label: s.label,
      multicam: s.mc || null,
      project: s.project || null,
      phase: current,
      status: st.status,
      pct: pct == null ? null : Math.round(pct),
      text: running && p.phase ? String(p.phase).slice(0, 120) : null,
      steps: Object.fromEntries(phases.map((k) => [k, s.steps[k].status])),
    };
  }

  return {
    snapshot,
    dashboardState,
    isBusy,
    cutMulticams,
    checkQueue,
    queueAdd: (a) => { queue.add(a); return snapshot(); },
    queueRemove: (a) => { queue.remove(a); return snapshot(); },
    queueClear: () => { queue.clear(); return snapshot(); },
    queueRun: () => { queue.run(); return snapshot(); },
    queueStop: () => { queue.stop(); return snapshot(); },
    queueWhenIdle: () => queue.whenIdle(),
    headlessAdd: (a) => { headless.add(a); return snapshot(); },
    headlessRemove: (a) => { headless.remove(a); return snapshot(); },
    headlessFinish: (a) => { headless.finish(a); return snapshot(); },
    headlessMove: async (a) => { await moveShoot(a); return snapshot(); },
    headlessRedo: (a) => { const made = headless.redo(a); return { ...snapshot(), made }; },
    headlessMore: (a) => { const made = headless.more(a); return { ...snapshot(), made }; },
    headlessPick: (a) => { const made = headless.pickMore(a); return { ...snapshot(), made }; },
    checkAtem: ({ folder } = {}) => checkAtem(String(folder || ''), ffmpegPath || 'ffmpeg'),
    headlessRun: ({ label, restart } = {}) => { headless.run({ label, restart }); return snapshot(); },
    headlessStop: () => { headless.stop(); return snapshot(); },
    headlessApprove: (a) => { headless.approve(a); return snapshot(); },
    headlessBuildAll: (a) => { startBuildAll(a); return snapshot(); },
    // card ingest's "Start cut-through when done": the shoot waits for the copy, then runs (joins a run that's going)
    headlessFromIngest: (a) => {
      headless.add({ ...a, waitForIngest: true, waitForCards: true });
      if (!headless.isRunning()) headless.run();
      return snapshot();
    },
    headlessWhenIdle: () => headless.whenIdle(),
    scanFolder: ({ folder } = {}) => scanFolder(String(folder || '')),
    // the mixer takes' tracks (solo / conversation), read off the main thread: NAS reads take seconds
    probeAudio: ({ folder } = {}) => new Promise((resolve, reject) => {
      const { Worker } = require('worker_threads');
      const w = new Worker(`const { parentPort, workerData } = require('worker_threads');
        const { probeTakes } = require(workerData.mod);
        try { parentPort.postMessage({ ok: true, data: probeTakes(workerData.folder) }); } catch (e) { parentPort.postMessage({ ok: false, error: e.message }); }`,
      { eval: true, workerData: { mod: path.join(__dirname, 'cut_through_headless.js'), folder: String(folder || '') } });
      w.once('message', (m) => { w.terminate(); if (m.ok) resolve(m.data); else reject(new Error(m.error)); });
      // a worker that can't load the module (packaged app): read it here instead
      w.once('error', () => { try { resolve(require('./cut_through_headless').probeTakes(String(folder || ''))); } catch (e) { reject(e); } });
    }),
    listMulticams,
    select: pageSelect,
    onProject,
    setRunFolder: pageRunFolder,
    updateSettings,
    checkSetup,
    installPack,
    testPack,
    saveAngleRules,
    runPrep: notWhileQueued(runPrep),
    runTranscribe: notWhileQueued(runTranscribe),
    cancel,
    cancelAll: () => { bg.cancel(); return cancel(); },   // quitting: no child process is left behind
    runPlan: notWhileQueued(runPlan),
    useExistingPlan: notWhileQueued(useExistingPlan),
    readMarks,
    listLposProjects,
    nameMulticamTimelines,
    findVideos: notWhileQueued(findVideos),
    setManuscript: notWhileQueued(setManuscript),
    readSlate: notWhileQueued(readSlate),
    setSlateAngle: notWhileQueued(setSlateAngle),
    setSlateBox,
    slateFrame,
    updateVideo: notWhileQueued(updateVideo),
    joinVideos: notWhileQueued(joinVideos),
    splitVideo: notWhileQueued(splitVideo),
    addMarkedVideo: notWhileQueued(addMarkedVideo),
    findFromMarkers: notWhileQueued(findFromMarkers),
    findWithoutMarkers: notWhileQueued(findWithoutMarkers),
    planVideos: notWhileQueued(planVideos),
    prepareBatch: notWhileQueued(prepareBatch),
    prepareMarkedBatch: notWhileQueued(prepareMarkedBatch),
    discardBatch: notWhileQueued(discardBatch),
    submitBatch: notWhileQueued(submitBatch),
    refreshBatch,
    cancelBatch: notWhileQueued(cancelBatch),
    collectBatch: notWhileQueued(collectBatch),
    runBuild: notWhileQueued(runBuild),
    runCheck: notWhileQueued(runCheck),
    runCompare: notWhileQueued(runCompare),
    runScore: notWhileQueued(runScore),
    onWorkerLog
  };
}

function errMsg(err) {
  if (!err) return 'unknown error';
  if (typeof err === 'string') return err;
  if (err.error && typeof err.error === 'object') return err.error.message || JSON.stringify(err.error);
  return err.error || err.message || String(err);
}

module.exports = {
  createCutThrough,
  parseProgress,
  parseRead,
  sanitizeLabel,
  micAngles,
  planKind,
  dayFrames,
  parseSection,
  frameToTc,
  defaultAngleRoles,
  rolesOf
};
