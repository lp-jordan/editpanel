'use strict';
/**
 * Cut-through background (headless) runs (plan: /Users/lpos/lp-app-ecosystem/docs/cut-through-headless-plan.md).
 *
 * A run is a shoot FOLDER (CAM n + AUDIO/<take>), not a multicam: nothing here needs Resolve.
 * Each run waits until its folder stops changing (ingest finished), then Prep from the folder
 * (prepare_folder.py: timecode, the mixer's LTC track, skips), Transcribe, Find videos, and Plan every
 * video — so the morning starts at Build. Build (Resolve open on the run's project) imports the
 * footage, makes the multicam, builds, and removes the first multicam (cut_through.js runBuild).
 *
 * It drives the one-label engine in cut_through.js through `eng`, as the multicam queue does
 * (cut_through_queue.js), so every step writes the same run files as by hand. A step whose output
 * is newer than its input is skipped, so Run again resumes. A failed run is marked and the next goes.
 * Saved in prefs (cutThrough.headless); the classic page and queue are untouched.
 */
const fs = require('fs');
const path = require('path');

const PHASES = ['wait', 'prep', 'transcribe', 'videos', 'plan'];
const COST_LIMIT_USD = 6;           // a run's batch (one multicam) costing more waits for the editor's OK (Jordan 2026-12-14)
const BATCH_WAIT_MS = 2 * 60 * 1000;  // how often a sent batch is checked
const BATCH_LIVE = ['in_progress', 'canceling'];

/** The run waits for the editor (a Plan over the cost limit): not a failure, nothing is lost. */
class Hold extends Error {}

const QUIET_MIN = 10;               // the folder must hold still this long before Prep (ingest done)
const VIDEO_EXTS = new Set(['.mxf', '.mp4', '.mov']);
const AUDIO_EXTS = new Set(['.wav', '.bwf']);
const CAM_RE = /CAM\s*0*(\d+)/i;
const LETTER_RE = /^([A-D])\s*[-_ ]?\s*CAM$/i;                    // "A CAM" → Camera 1
const ATEM_FILE_RE = /\bCAM\s*0*(\d+)\s+\d+\.(?:mp4|mov)$/i;   // the ATEM's "<Session> CAM 1 01.mp4"
const TEMP_RE = /\.ingesting$|\.ci-\d+/i;                         // a copy still in progress

function folderCam(name) {
  const l = LETTER_RE.exec(name);
  if (l) return l[1].toUpperCase().charCodeAt(0) - 64;
  const m = CAM_RE.exec(name);
  return m ? Number(m[1]) : null;
}

function mtime(p) {
  try { return fs.statSync(p).mtimeMs; } catch (_) { return null; }
}

/** What's in a shoot folder: camera cards (A–D CAM or CAM n), the ATEM's recording (inputs), mixer
 *  takes and channels, total size + newest change, and copies still in progress. */
function scanFolder(folder) {
  const out = { folder, cameras: {}, atem: {}, takes: 0, channels: [], bytes: 0, newest: 0, files: 0, copying: 0 };
  const chans = new Set();
  const walk = (dir, cam, inAudio, depth) => {
    if (depth > 8) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    let wavHere = false;
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.toLowerCase() === 'cutthrough') continue;
        const n = folderCam(e.name);
        walk(p, n != null ? n : cam, inAudio || /^audio$/i.test(e.name), depth + 1);
        continue;
      }
      const ext = path.extname(e.name).toLowerCase();
      let st = null;
      try { st = fs.statSync(p); } catch (_) { continue; }
      out.bytes += st.size;
      out.newest = Math.max(out.newest, st.mtimeMs);
      if (TEMP_RE.test(e.name)) { out.copying += 1; continue; }
      out.files += 1;
      const atem = VIDEO_EXTS.has(ext) ? ATEM_FILE_RE.exec(e.name) : null;
      if (atem) {
        out.atem[atem[1]] = (out.atem[atem[1]] || 0) + 1;
      } else if (inAudio && AUDIO_EXTS.has(ext)) {
        wavHere = true;
        const m = /^(?:CH)?\s*(\d{1,2})/i.exec(e.name);
        if (m) chans.add(Number(m[1]));
      } else if (cam != null && VIDEO_EXTS.has(ext)) {
        out.cameras[cam] = (out.cameras[cam] || 0) + 1;
      }
    }
    if (wavHere) out.takes += 1;
  };
  walk(folder, null, false, 0);
  out.channels = [...chans].sort((a, b) => a - b);
  return out;
}

/**
 * eng: { snapshot, select, runPrep, runTranscribe, readSlate, findVideos, planVideos, cancel, busy(),
 *        holdProject(on), useProject(name), restoreProject(), hasRunFolder(project), saveHeadless(label, settings), sanitizeLabel }
 */
function createHeadless({ eng, getPrefs, setPrefs, emit, onEnded = null, now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)), quietMin = QUIET_MIN }) {
  let running = false;
  let stopping = false;
  let current = null;               // { label, phase }

  function load() {
    const h = ((getPrefs() || {}).cutThrough || {}).headless;
    return h && Array.isArray(h.items) ? h : { items: [] };
  }
  let q = load();
  if (q.items.some((it) => it.status === 'running' || it.status === 'waiting')) {
    q.items = q.items.map((it) => (['running', 'waiting'].includes(it.status) ? { ...it, status: 'stopped' } : it));
  }

  function save() {
    const p = (getPrefs() || {}).cutThrough || {};
    setPrefs({ cutThrough: { ...p, headless: q } });
  }
  function state() { return { ...q, running, current, phases: PHASES }; }
  function changed() { save(); emit(); }
  function guardIdle() { if (running) throw new Error('A background run is going — stop it first'); }

  /** One run: a folder, its label, the Resolve project it's built into, and Prep/Plan settings. */
  function add({ folder, label, project, roles = {}, ltcChannel = 7, shiftFrames = 0, delivery = '', direction = '', waitForIngest = true,
    waitForCards = false } = {}) {
    const dir = String(folder || '').trim();
    if (!dir || !fs.existsSync(dir)) throw new Error('Pick the shoot folder');
    if (!project) throw new Error('Open the Resolve project this shoot is built into first');
    if (!eng.hasRunFolder(project)) throw new Error(`Choose a run folder for ${project} first`);
    const name = eng.sanitizeLabel(label || path.basename(dir));
    if (!name) throw new Error('Give the run a label');
    if (q.items.some((it) => it.label === name && it.project === project)) throw new Error(`${name} is already in the list`);
    const clean = {};
    for (const [ch, angle] of Object.entries(roles || {})) {
      if (/^\d+$/.test(String(ch)) && /^Camera \d+$/.test(String(angle || ''))) clean[String(Number(ch))] = String(angle);
    }
    const it = { folder: dir, label: name, project, roles: clean, ltcChannel: Number(ltcChannel) || 7,
      shiftFrames: Number(shiftFrames) || 0, delivery: String(delivery || ''), direction: String(direction || '').slice(0, 4000),
      waitForIngest: waitForIngest !== false,
      // started from card ingest (step 6): wait for that copy to finish, not for 10 quiet minutes
      waitForCards: Boolean(waitForCards),
      status: 'queued', phase: null, done: {}, error: null, result: null, addedAt: now() };
    eng.saveHeadless(name, it);
    q.items.push(it);
    changed();
    return state();
  }

  function remove({ label } = {}) {
    guardIdle();
    q.items = q.items.filter((it) => it.label !== label);
    changed();
    return state();
  }

  function fresh(phase, f, it) {
    const day = mtime(f.day);
    if (phase === 'wait') return Boolean(day) || Boolean(it.done && it.done.wait);
    if (phase === 'prep') return Boolean(day);
    const words = mtime(f.words);
    if (phase === 'transcribe') return Boolean(day && words && words >= day);
    const vids = mtime(f.videos);
    if (phase === 'videos') return Boolean(words && vids && vids >= words);
    return false;                                     // plan: the engine knows which videos still need it
  }

  /** Ingest finished = the folder's size and newest change hold still for quietMin minutes. */
  async function waitQuiet(it) {
    let last = null;
    let stillSince = null;
    for (;;) {
      if (stopping) throw new Error('stopped');
      const s = scanFolder(it.folder);
      const sig = `${s.files}:${s.bytes}:${s.newest}`;
      if (sig !== last) { last = sig; stillSince = now(); }
      const quietFor = (now() - stillSince) / 60000;
      it.result = { ...(it.result || {}), waiting: { files: s.files, gb: Math.round(s.bytes / 1e8) / 10, quietFor: Math.floor(quietFor) } };
      emit();
      if (s.files && !s.copying && quietFor >= quietMin) return;
      await sleep(30 * 1000);
    }
  }

  /** Started from card ingest: wait while the cards copy, then while anything is still being copied in. */
  async function waitCards(it) {
    for (;;) {
      if (stopping) throw new Error('stopped');
      const s = scanFolder(it.folder);
      it.result = { ...(it.result || {}), waiting: { files: s.files, gb: Math.round(s.bytes / 1e8) / 10, cards: true } };
      emit();
      const ing = eng.ingestState ? eng.ingestState() : null;
      if (ing === 'canceled') throw new Error('Card ingest was canceled');
      if (ing !== 'running' && !s.copying) {
        if (!s.files) throw new Error('The shoot folder is empty');
        return;
      }
      await sleep(30 * 1000);
    }
  }

  function costLimit() {
    const v = Number(((getPrefs() || {}).cutThrough || {}).costLimitUsd);
    return Number.isFinite(v) && v > 0 ? v : COST_LIMIT_USD;
  }

  /** Every shoot whose batch was sent: wait for Anthropic, then collect (refreshBatch collects an ended one). */
  async function collectAll() {
    for (;;) {
      const open = q.items.filter((it) => it.status === 'planning');
      if (!open.length || stopping) return;
      for (const it of open) {
        if (stopping) return;
        eng.useProject(it.project);
        eng.select({ mc: it.folder, label: it.label, source: 'folder' });
        let snap = eng.snapshot();
        const b0 = snap.videos && snap.videos.batch;
        if (!b0 || b0.id !== it.batchId) {
          it.status = 'failed'; it.phase = 'plan'; it.error = 'The sent batch is gone from this run';
          changed();
          continue;
        }
        current = { label: it.label, phase: 'plan' };
        try {
          snap = b0.collected ? snap : await eng.refreshBatch();
          const b = snap.videos && snap.videos.batch;
          if (b && b.collected) {
            it.result = { ...(it.result || {}), batch: 'collected', ...planned(snap) };
            if (it.result.failed) it.result.notes = [...(it.result.notes || []), `${it.result.failed} video${it.result.failed === 1 ? '' : 's'} couldn't be planned`];
            it.done = { ...it.done, plan: true };
            it.status = 'ready';
          } else if (b && !BATCH_LIVE.includes(b.status) && b.status !== 'ended') {
            throw new Error(`The batch ${b.status}`);
          }
        } catch (err) {
          it.status = 'failed';
          it.phase = 'plan';
          it.error = (err && err.message) || String(err);
        } finally {
          current = null;
          changed();
        }
      }
      if (q.items.some((it) => it.status === 'queued')) return;   // a shoot added meanwhile goes first
      if (q.items.some((it) => it.status === 'planning') && !stopping) await sleep(BATCH_WAIT_MS);
    }
  }

  /** Build all (step 7): what Build did for a shoot — ok, error, when. A failed one is tried again next time. */
  function markBuilt(label, info) {
    const it = q.items.find((x) => x.label === label);
    if (!it) return;
    it.built = { ...info, at: now() };
    changed();
  }

  /** The editor's OK for a Plan over the limit: up to that estimate, then the run carries on. */
  function approve({ label } = {}) {
    const it = q.items.find((x) => x.label === label);
    if (!it || it.status !== 'approve') throw new Error('Nothing waiting for an OK');
    it.approved = Number((it.result || {}).estimate) || 0;
    it.status = 'queued';
    it.error = null;
    changed();
    if (!running) run();
    return state();
  }

  function planned(snap) {
    const list = (snap.videos && snap.videos.videos) || [];
    return { videos: list.length, planned: list.filter((v) => v.plan && v.plan.status === 'planned').length,
      failed: list.filter((v) => v.plan && v.plan.status === 'failed').length };
  }

  async function runPhase(it, phase) {
    eng.useProject(it.project);
    eng.select({ mc: it.folder, label: it.label, source: 'folder' });
    let snap = eng.snapshot();
    if (fresh(phase, snap.files, it)) {
      it.done = { ...it.done, [phase]: true };
      return;
    }
    it.status = 'running';
    it.phase = phase;
    current = { label: it.label, phase };
    changed();
    if (phase === 'wait') {
      if (it.waitForCards) await waitCards(it);
      else if (it.waitForIngest === false) {       // footage already in: start now
        if (!scanFolder(it.folder).files) throw new Error('The shoot folder is empty');
      } else await waitQuiet(it);
    } else if (phase === 'prep') {
      snap = await eng.runPrep({});
      if (snap.steps.prep.status !== 'done') throw new Error(snap.steps.prep.error || `Prep ${snap.steps.prep.status}`);
      const mixer = (snap.day && snap.day.mixer) || {};
      it.result = { ...(it.result || {}), skips: (mixer.takes || []).reduce((n, t) => n + ((t.skips || []).length), 0),
        noLtc: (mixer.takes || []).filter((t) => t.error).length, audio: snap.day && snap.day.audio_source,
        notes: [...((snap.day && snap.day.notes) || [])] };
    } else if (phase === 'transcribe') {
      snap = await eng.runTranscribe({});
      if (snap.steps.transcribe.status !== 'done') throw new Error(snap.steps.transcribe.error || `Transcribe ${snap.steps.transcribe.status}`);
    } else if (phase === 'videos') {
      // two slate sources: LPOS's slate log and the Camera 6 read. Either one names the videos; the run
      // stops only when both fail (Jordan 2026-12-14) — renaming every video by hand is worse than Run again
      const notes = [...((it.result && it.result.notes) || [])].filter((x) => !/no slate code|^Slate (log|angle) not read/.test(x));
      const why = (err) => (err && err.message) || String(err);
      const stop = (detail) => new Error(`Slate not read (${detail}): connect LPOS, then Run again — Prep and Transcribe are kept`);
      if (snap.slateAngle) {
        let visualErr = null;
        let lposErr = null;
        try {
          snap = await eng.readSlate({ useClaude: false });            // the picture read, then Find videos with LPOS's log
        } catch (err) {
          if (/^Slate read, but Find videos failed/.test(why(err))) lposErr = err; else visualErr = err;
        }
        if (lposErr) {
          // the picture was read: name the videos from it alone
          snap = await eng.findVideos({ noSlate: true });
          const named = ((snap.videos && snap.videos.videos) || []).some((v) => v.code);
          if (!named) throw stop(`LPOS: ${why(lposErr).replace(/^Slate read, but Find videos failed: /, '')}; Camera 6 read found no codes`);
          notes.push(`Slate log not read (${why(lposErr).replace(/^Slate read, but Find videos failed: /, '')}): named from the Camera 6 read`);
        } else if (visualErr) {
          try {
            snap = await eng.findVideos({});
          } catch (err) {
            throw stop(`Camera 6: ${why(visualErr)}; LPOS: ${why(err)}`);
          }
          notes.push(`Slate angle not read (${why(visualErr)}): named from the LPOS slate log`);
        }
      } else {
        try {
          snap = await eng.findVideos({});
        } catch (err) {
          throw stop(`LPOS: ${why(err)}; no Camera 6`);
        }
      }
      const list = (snap.videos && snap.videos.videos) || [];
      if (!list.length) throw new Error('No videos found');
      const noCode = list.filter((v) => !v.code && !v.fromMarker && !v.marked).length;
      if (noCode) notes.push(`${noCode} recording${noCode === 1 ? '' : 's'} with no slate code: named no-code_1${noCode > 1 ? '…' : ''}`);
      it.result = { ...(it.result || {}), videos: list.length, noCode, notes };
    } else {
      // Plan goes as a batch (half price): priced first; over the limit the run waits for an OK
      const todo = ((snap.videos && snap.videos.videos) || []).filter((v) => v.include && !(v.plan && v.plan.status === 'planned'));
      let b = snap.videos && snap.videos.batch;
      const sent = b && b.id && !b.collected;
      if (todo.length && !sent) {
        if (!b || b.status !== 'draft') {
          snap = await eng.prepareBatch({ ids: todo.map((v) => v.id), delivery: it.delivery || undefined, direction: it.direction || undefined });
          b = snap.videos && snap.videos.batch;
          if (!b || b.status !== 'draft') throw new Error(snap.steps.plan.error || 'The batch could not be prepared');
        }
        const limit = costLimit();
        it.result = { ...(it.result || {}), estimate: b.estimate };
        if (b.estimate > limit && !(it.approved != null && b.estimate <= it.approved + 0.005)) {
          throw new Hold(`Plan needs your OK · about $${Number(b.estimate).toFixed(2)} (over $${limit})`);
        }
        snap = await eng.submitBatch();
        b = snap.videos && snap.videos.batch;
      }
      if (b && b.id && !b.collected) {
        it.batchId = b.id;
        it.result = { ...(it.result || {}), batch: 'sent' };
        return;                                   // collected once every shoot has had its turn (collectAll)
      }
      it.result = { ...(it.result || {}), ...planned(eng.snapshot()) };
      if (it.result.failed) {
        const notes = [...(it.result.notes || [])].filter((x) => !/couldn't be planned$/.test(x));
        notes.push(`${it.result.failed} video${it.result.failed === 1 ? '' : 's'} couldn't be planned`);
        it.result.notes = notes;
      }
    }
    it.done = { ...it.done, [phase]: true };
  }

  let runPromise = null;
  function run() {
    guardIdle();
    if (!q.items.length) throw new Error('Add a shoot folder first');
    if (eng.busy()) throw new Error(`${eng.busy()} is still running`);
    running = true;
    stopping = false;
    q.error = null;
    q.endedAt = null;
    q.items = q.items.map((it) => (['ready', 'approve', 'planning'].includes(it.status) ? it : { ...it, status: 'queued', phase: null, error: null }));
    eng.holdProject(true);
    changed();
    runPromise = loop();
    return state();
  }

  async function loop() {
    try {
      // one run all the way through before the next: the first shoot is ready first
      do {
      for (const it of q.items) {
        if (stopping) break;
        if (['failed', 'ready', 'approve', 'planning'].includes(it.status)) continue;
        for (const phase of PHASES) {
          if (stopping) break;
          try {
            await runPhase(it, phase);
            it.status = phase === 'plan' ? (it.done && it.done.plan ? 'ready' : 'planning') : 'waiting';
            it.phase = phase;
          } catch (err) {
            if (stopping) { it.status = 'stopped'; it.error = null; break; }
            if (err instanceof Hold) { it.status = 'approve'; it.phase = phase; it.error = err.message; break; }
            it.status = 'failed';
            it.phase = phase;
            it.error = (err && err.message) || String(err);
            break;
          } finally {
            current = null;
            changed();
          }
        }
      }
      await collectAll();
      } while (!stopping && q.items.some((it) => it.status === 'queued'));
    } finally {
      const wasStopped = stopping;
      running = false;
      stopping = false;
      current = null;
      if (wasStopped) q.items = q.items.map((it) => (['queued', 'waiting', 'running'].includes(it.status) ? { ...it, status: 'stopped' } : it));
      else q.endedAt = now();
      eng.restoreProject();
      eng.holdProject(false);
      changed();
      if (!wasStopped && onEnded) {
        try {
          onEnded({ total: q.items.length, ready: q.items.filter((it) => it.status === 'ready').length,
            failed: q.items.filter((it) => it.status === 'failed').length,
            approve: q.items.filter((it) => it.status === 'approve').map((it) => ({ label: it.label, estimate: (it.result || {}).estimate })) });
        } catch (_) { /* never stops the run */ }
      }
    }
  }

  function stop() {
    if (!running) return state();
    stopping = true;
    eng.cancel();
    emit();
    return state();
  }

  return { state, add, remove, run, stop, approve, markBuilt, isRunning: () => running, whenIdle: () => runPromise || Promise.resolve() };
}

module.exports = { createHeadless, scanFolder, PHASES };
