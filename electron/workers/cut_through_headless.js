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
 * is newer than its input is skipped, so Continue picks up where it stopped. A failed run is marked and the next goes.
 * Saved in prefs (cutThrough.headless); the classic page and queue are untouched.
 */
const fs = require('fs');
const path = require('path');
const narrationLib = require('./cut_through_narration');

const PHASES = ['wait', 'prep', 'transcribe', 'videos', 'plan'];
const SYNC_PHASES = ['wait', 'prep'];   // Sync only: the editor cuts by hand, so nothing is transcribed or planned
// a webinar (it.webinar = { files, script }) has every phase: 'videos' finds its slides, or the script's chapters
// Add new footage (it.more.scan): the folder's videos are found again from the first run's words, then the editor picks
const SCAN_PHASES = ['wait', 'prep', 'videos'];
const phasesOf = (it) => (it.syncOnly ? SYNC_PHASES : it.more && it.more.scan ? SCAN_PHASES : PHASES);
const COST_LIMIT_USD = 6;           // a run's batch (one multicam) costing more waits for the editor's OK (Jordan 2026-12-14)
const BATCH_ASK_MS = 60 * 1000;         // between steps: not more often than this
const DONE = ['ready', 'approve', 'pick', 'failed', 'stopped'];   // the run has let go of these
const KEPT = ['ready', 'approve', 'pick', 'planning'];          // Run leaves these as they are
/** No connection / Anthropic briefly unavailable: nothing is wrong with the batch. */
const offline = (err) => Boolean(err) && (err.status === 429 || err.status >= 500
  || /connection error|timed? ?out|ENOTFOUND|ECONN|EAI_AGAIN|fetch failed|network/i.test(err.message || ''));
const BATCH_WAIT_MS = 2 * 60 * 1000;  // how often a sent batch is checked
const BATCH_LIVE = ['in_progress', 'canceling'];

/** The run waits for the editor (a Plan over the cost limit): not a failure, nothing is lost. */
class Hold extends Error {}
/** The run waits for the editor to pick videos (Add new footage). */
class Pick extends Error {}

const QUIET_MIN = 10;               // the folder must hold still this long before Prep (ingest done)
const VIDEO_EXTS = new Set(['.mxf', '.mp4', '.mov']);
const AUDIO_EXTS = new Set(['.wav', '.bwf']);
const RECORDING_EXTS = new Set(['.wav', '.bwf', '.mp3', '.m4a', '.aac', '.aif', '.aiff', '.flac', '.mp4', '.mov', '.m4v', '.mkv', '.mxf']);   // a webinar's
const AUDIO_DIR_RE = /^(?:audio|CQ-?MT\s*\d+)$/i;   // AUDIO/…, or the mixer's take folders on their own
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

/** Subfolders (full paths) that are shoots of their own, left out as Prep does (prepare_folder.own_shoots): a
 *  "DAY 2" with its own camera clips and AUDIO inside day 1's folder, when the rest is a shoot without it. */
function ownShoots(folder) {
  const cams = [];                               // each clip's and take file's parent folders, outermost first
  const takes = [];
  const walk = (dir, parents, cam, inAudio, depth) => {
    if (depth > 8) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      if (e.isDirectory()) {
        if (e.name.toLowerCase() === 'cutthrough') continue;
        const p = path.join(dir, e.name);
        const c = folderCam(e.name) != null;
        const a = AUDIO_DIR_RE.test(e.name);
        walk(p, cam || inAudio || c || a ? parents : [...parents, p], cam || c, inAudio || a, depth + 1);
        continue;
      }
      const ext = path.extname(e.name).toLowerCase();
      if (TEMP_RE.test(e.name)) continue;
      if (inAudio) { if (AUDIO_EXTS.has(ext)) takes.push(parents); }
      else if (VIDEO_EXTS.has(ext) && (cam || ATEM_FILE_RE.test(e.name))) cams.push(parents);
    }
  };
  walk(folder, [], false, false, 0);
  const inTakes = new Set(takes.flat());
  const both = [...new Set(cams.flat())].filter((d) => inTakes.has(d))
    .sort((a, b) => a.split(path.sep).length - b.split(path.sep).length || (a < b ? -1 : 1));
  const out = [];
  for (const d of both) {
    if (out.some((o) => d.startsWith(o + path.sep))) continue;
    const others = both.filter((x) => !d.startsWith(x + path.sep));            // d, and its neighbours like it
    const rest = (list) => list.some((ps) => !ps.some((x) => others.includes(x)));
    if (rest(cams) && rest(takes)) out.push(d);
  }
  return out;
}

/** What's in a shoot folder: camera cards (A–D CAM or CAM n), the ATEM's recording (inputs), mixer
 *  takes and channels, total size + newest change, and copies still in progress. */
function scanFolder(folder) {
  const out = { folder, cameras: {}, atem: {}, takes: 0, channels: [], bytes: 0, newest: 0, files: 0, copying: 0, recordings: [] };
  const own = ownShoots(folder);
  out.leftOut = own.map((d) => path.relative(folder, d));
  const chans = new Set();
  const walk = (dir, cam, inAudio, depth) => {
    if (depth > 8) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    if (ents.some((e) => /^day_.+\.json$/.test(e.name))) return;      // a run's own folder: its sound copies aren't footage
    let wavHere = false;
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.toLowerCase() === 'cutthrough' || own.includes(p)) continue;
        const n = folderCam(e.name);
        walk(p, n != null ? n : cam, inAudio || AUDIO_DIR_RE.test(e.name), depth + 1);
        continue;
      }
      const ext = path.extname(e.name).toLowerCase();
      let st = null;
      try { st = fs.statSync(p); } catch (_) { continue; }
      out.bytes += st.size;
      out.newest = Math.max(out.newest, st.mtimeMs);
      if (TEMP_RE.test(e.name)) { out.copying += 1; continue; }
      out.files += 1;
      if (RECORDING_EXTS.has(ext)) out.recordings.push({ path: p, name: path.relative(folder, p), bytes: st.size });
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
  out.recordings.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
  out.channels = [...chans].sort((a, b) => a - b);
  return out;
}

const ATEM_MISS_SEC = 300;          // as prepare_folder.py's
const ATEM_SAME_SEC = 6;

/** Camera recordings the ATEM has no recording of, by length (they start and stop together; their clocks are often
 *  hours apart). cards, atem = [{ cam, sec }] → { n, minutes } or null. As prepare_folder.atem_missing. */
function atemMissing(cards, atem) {
  const by = (rows) => [...new Set(rows.map((r) => r.cam))].sort((a, b) => a - b).map((n) => rows.filter((r) => r.cam === n).map((r) => r.sec).sort((a, b) => b - a));
  const recs = by(atem).reduce((a, b) => (b.length > a.length ? b : a), []);
  let best = null;
  for (const secs of by(cards)) {
    const left = [...recs];
    const missing = [];
    let held = 0;
    for (const s of secs) {
      const m = left.length ? left.reduce((a, b) => (Math.abs(b - s) < Math.abs(a - s) ? b : a)) : null;
      if (m != null && Math.abs(m - s) <= ATEM_SAME_SEC) { left.splice(left.indexOf(m), 1); held += s; } else if (s >= ATEM_MISS_SEC) missing.push(s);
    }
    // the camera that follows the ATEM best says what's missing; level ones: fewer pieces, then the longest
    const rank = [Math.floor(held / 60), -missing.length, missing.reduce((a, b) => a + b, 0)];
    const k = best ? rank.findIndex((x, i) => x !== best.rank[i]) : 0;
    if (held >= ATEM_MISS_SEC && k >= 0 && (!best || rank[k] > best.rank[k])) best = { rank, missing };
  }
  return best && best.missing.length ? { n: best.missing.length, minutes: Math.round(best.missing.reduce((a, b) => a + b, 0) / 60) } : null;
}

/** New cut-through: is an ATEM folder ("<Session> 2") missing? Reads each clip's length with ffmpeg → atemMissing's. */
async function checkAtem(folder, ffmpeg) {
  const scan = scanFolder(folder);
  const clips = [];
  const root = (rel) => path.join(folder, rel);
  for (const f of scan.recordings) {
    if (!VIDEO_EXTS.has(path.extname(f.name).toLowerCase())) continue;
    const atem = ATEM_FILE_RE.test(f.name);
    const cam = f.name.split(path.sep).slice(0, -1).map(folderCam).filter((n) => n != null).pop();
    if (atem || (cam >= 1 && cam <= 4)) clips.push({ file: root(f.name), atem, cam: atem ? Number(ATEM_FILE_RE.exec(f.name)[1]) : cam });
  }
  if (!clips.some((c) => c.atem) || !clips.some((c) => !c.atem)) return null;
  const { execFile } = require('child_process');
  const read = (c) => new Promise((resolve) => {
    execFile(ffmpeg, ['-hide_banner', '-i', c.file], { timeout: 60000, windowsHide: true }, (_e, _o, err) => {
      const d = /Duration:\s*(\d+):(\d+):([\d.]+)/.exec(err || '');
      if (d) c.sec = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
      resolve();
    });
  });
  const todo = [...clips];
  await Promise.all(Array.from({ length: 4 }, async () => { while (todo.length) await read(todo.shift()); }));
  const known = clips.filter((c) => c.sec);
  return atemMissing(known.filter((c) => !c.atem), known.filter((c) => c.atem));
}

/** One mono WAV channel file: where its samples are and how they're stored. null when unreadable. */
function wavInfo(fd) {
  const head = Buffer.alloc(12);
  if (fs.readSync(fd, head, 0, 12, 0) < 12 || head.toString('ascii', 0, 4) !== 'RIFF' || head.toString('ascii', 8, 12) !== 'WAVE') return null;
  let pos = 12;
  let fmt = null;
  const ch = Buffer.alloc(8);
  for (let n = 0; n < 64; n += 1) {
    if (fs.readSync(fd, ch, 0, 8, pos) < 8) return null;
    const id = ch.toString('ascii', 0, 4);
    const size = ch.readUInt32LE(4);
    if (id === 'fmt ') {
      const b = Buffer.alloc(Math.min(size, 40));
      fs.readSync(fd, b, 0, b.length, pos + 8);
      fmt = { format: b.readUInt16LE(0), channels: b.readUInt16LE(2), rate: b.readUInt32LE(4), bits: b.readUInt16LE(14) };
    } else if (id === 'data') {
      if (!fmt) return null;
      return { ...fmt, start: pos + 8, bytes: size, frame: (fmt.bits / 8) * fmt.channels };
    }
    pos += 8 + size + (size % 2);
  }
  return null;
}

/** Levels of a channel file, in dBFS, from `blocks` short reads spread through it (first channel only). */
function wavLevels(file, blocks = 40, blockSec = 0.25, inOrder = false) {
  let fd = null;
  try {
    fd = fs.openSync(file, 'r');
    const w = wavInfo(fd);
    if (!w || ![16, 24, 32].includes(w.bits)) return null;
    const total = Math.floor(w.bytes / w.frame);
    const per = Math.max(1, Math.floor(w.rate * blockSec));
    if (total < per) return null;
    const out = [];
    const buf = Buffer.alloc(per * w.frame);
    const bps = w.bits / 8;
    for (let k = 0; k < blocks; k += 1) {
      const at = Math.floor(((k + 0.5) / blocks) * (total - per));
      const got = fs.readSync(fd, buf, 0, buf.length, w.start + at * w.frame);
      const n = Math.floor(got / w.frame);
      let sum = 0;
      for (let i = 0; i < n; i += 1) {
        const o = i * w.frame;
        let v;
        if (w.format === 3 && w.bits === 32) v = buf.readFloatLE(o);
        else if (w.bits === 16) v = buf.readInt16LE(o) / 32768;
        else if (w.bits === 24) v = buf.readIntLE(o, 3) / 8388608;
        else v = buf.readInt32LE(o) / 2147483648;
        sum += v * v;
      }
      out.push(n ? 10 * Math.log10(sum / n + 1e-12) : -120);
    }
    return inOrder ? out : out.sort((a, b) => a - b);
  } catch (_) {
    return null;
  } finally {
    if (fd != null) try { fs.closeSync(fd); } catch (_) { /* closed */ }
  }
}

/** Two live mics: two people in turn, or one person with a backup? As Prep (prepare_folder.two_people). */
function twoPeople(a, b) {
  const la = wavLevels(a, 120, 0.25, true);
  const lb = wavLevels(b, 120, 0.25, true);
  if (!la || !lb) return false;
  const top = la.map((v, k) => Math.max(v, lb[k]));
  const floor = pctl([...top].sort((x, y) => x - y), 0.9) - 15;
  const diff = la.map((v, k) => v - lb[k]).filter((_, k) => top[k] > floor);
  const part = (f) => diff.filter(f).length / Math.max(1, diff.length);
  return part((d) => d > 6) >= 0.05 && part((d) => d < -6) >= 0.05;
}

const pctl = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];

/**
 * A quick look at the mixer takes when a shoot folder is picked (no Python, a few seconds over the NAS):
 * which takes carry timecode (this shoot; takes from earlier shoots on the same card usually don't), and
 * which tracks are live in each → solo (one voice) or conversation (two or more speaker tracks).
 * Same live rule as Prep (prepare_folder.live_tracks): p90 above −50 dBFS and 10 dB of movement.
 */
function probeTakes(folder, { ltcChannel = 7, speakerTracks = [4, 5, 6] } = {}) {
  const own = ownShoots(folder);
  const takes = new Map();                       // take folder → { channel: file }
  const walk = (dir, inAudio, depth) => {
    if (depth > 8) return;
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return; }
    for (const e of ents) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.toLowerCase() !== 'cutthrough' && !own.includes(p)) walk(p, inAudio || AUDIO_DIR_RE.test(e.name), depth + 1);
        continue;
      }
      if (!inAudio || !AUDIO_EXTS.has(path.extname(e.name).toLowerCase()) || TEMP_RE.test(e.name)) continue;
      const m = /^(?:CH)?\s*(\d{1,2})/i.exec(e.name);
      if (!m) continue;
      if (!takes.has(dir)) takes.set(dir, {});
      takes.get(dir)[Number(m[1])] = p;
    }
  };
  walk(folder, false, 0);
  const entries = [...takes.entries()].sort(([a], [b]) => a.localeCompare(b));
  // timecode first (a few short reads per take), then the tracks of this shoot's takes only
  const tcOf = entries.map(([, chans]) => {
    const tc = chans[ltcChannel] ? wavLevels(chans[ltcChannel], 12, 0.1) : null;
    return Boolean(tc && pctl(tc, 0.5) > -40);
  });
  const anyTc = tcOf.some(Boolean);
  const list = entries.map(([dir, chans], k) => {
    const hasTc = tcOf[k];
    if (anyTc && !hasTc) return { take: path.basename(dir), timecode: false, live: [], kind: null };
    const live = [];
    for (const [c, f] of Object.entries(chans)) {
      if (Number(c) === ltcChannel) continue;
      const lv = wavLevels(f);
      if (lv && pctl(lv, 0.9) > -50 && pctl(lv, 0.9) - pctl(lv, 0.1) > 10) live.push(Number(c));
    }
    live.sort((a, b) => a - b);
    let speakers = live.filter((c) => speakerTracks.includes(c));
    // a conversation on the two solo mics (Frenzy)
    if (!speakers.length && live.length === 2 && live[0] === 1 && live[1] === 2 && twoPeople(chans[1], chans[2])) speakers = live;
    const kind = speakers.length >= 2 ? 'convo' : live.length ? 'solo' : 'silent';
    return { take: path.basename(dir), timecode: hasTc, live, kind, speakers };
  });
  const ours = anyTc ? list.filter((t) => t.timecode) : list;
  return {
    takes: list,
    timecode: anyTc,
    shoot: ours.length,
    other: list.length - ours.length,
    solo: ours.filter((t) => t.kind === 'solo').length,
    convo: ours.filter((t) => t.kind === 'convo').length,
    speakerTracks: [...new Set(ours.filter((t) => t.kind === 'convo').flatMap((t) => t.speakers))].sort((a, b) => a - b)
  };
}

/**
 * eng: { snapshot, select, runPrep, runTranscribe, readSlate, findVideos, planVideos, cancel, busy(),
 *        holdProject(on), useProject(name), restoreProject(), hasRunFolder(project), saveHeadless(label, settings), sanitizeLabel }
 */
function createHeadless({ eng, getPrefs, setPrefs, emit, onEnded = null, onShoot = null, now = () => Date.now(),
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
  function state() {
    return { ...q, items: q.items.map((it) => ({ ...it, runDir: eng.runDirOf ? eng.runDirOf(it) : null })), running, current, phases: PHASES };
  }
  function changed() { save(); emit(); }
  /** The run still works on this shoot (planned, stopped and waiting-for-an-OK ones are the page's). */
  function holds(label, project) {
    return running && q.items.some((it) => it.label === label && it.project === project && !it.finishedAt && !DONE.includes(it.status));
  }
  const lockedBy = (it) => (eng.lockedBy ? eng.lockedBy(it) : null);
  /** One shoot reached its end in this run: planned, needs an OK, or failed. more = others are still going. */
  function shootDone(it) {
    if (!onShoot || !['ready', 'approve', 'pick', 'failed'].includes(it.status)) return;
    try { onShoot(it, q.items.some((x) => x !== it && !x.finishedAt && !DONE.includes(x.status))); } catch (_) { /* never stops the run */ }
  }
  /** A shoot by name; a built one keeps its name in its project, so without a project the unbuilt one is meant. */
  const find = (label, project) => q.items.find((it) => it.label === label && (project ? it.project === project : !it.built))
    || (project ? undefined : q.items.find((it) => it.label === label));
  /** Changing a shoot on the list is fine beside the run, unless the run or Build has that one. */
  function guardFree(it) {
    if (holds(it.label, it.project)) throw new Error(`${it.label} is in the background run — stop the run first`);
    if (lockedBy(it)) throw new Error(`${it.label}: ${lockedBy(it)} is still running`);
  }

  /** Saved but not there (a drive not connected) is said as such: the page's button is Choose run folder either way. */
  function noRunFolder(project) {
    const dir = eng.runFolderOf ? eng.runFolderOf(project) : null;
    return dir ? `Run folder not reachable: ${dir} — connect the drive, or choose run folder again` : `Choose a run folder for ${project} first`;
  }

  /** One run: a folder, its label, the project whose run folder its files are in, and Prep/Plan settings. */
  function add({ folder, label, project, roles = {}, ltcChannel = 7, shiftFrames = 0, delivery = '', direction = '', waitForIngest = true,
    waitForCards = false, syncOnly = false, webinar = null, noMixer = '' } = {}) {
    const files = webinar ? (webinar.files || []).map((f) => String(f || '').trim()).filter(Boolean) : [];
    if (webinar && !files.length) throw new Error('Pick the recording');
    const lost = files.find((f) => !fs.existsSync(f));
    if (lost) throw new Error(`Recording not found: ${lost}`);
    if (webinar && webinar.script) narrationLib.readManuscript(String(webinar.script));   // a PDF or an unreadable file stops here, not overnight
    const dir = String(folder || '').trim();
    if (!dir || !fs.existsSync(dir)) throw new Error('Pick the shoot folder');
    if (!project) throw new Error('Open a Resolve project first');   // only for the run folder: Build decides where it goes
    if (!eng.hasRunFolder(project)) throw new Error(noRunFolder(project));
    const name = eng.sanitizeLabel(label || path.basename(dir));
    if (!name) throw new Error('Give the run a label');
    if (q.items.some((it) => it.label === name && (it.project === project || !(it.built && it.built.ok)))) throw new Error(`${name} is already in the list`);
    const clean = {};
    for (const [ch, angle] of Object.entries(roles || {})) {
      if (/^\d+$/.test(String(ch)) && /^Camera \d+$/.test(String(angle || ''))) clean[String(Number(ch))] = String(angle);
    }
    const it = { folder: dir, label: name, project, roles: clean, ltcChannel: Number(ltcChannel) || 7,
      shiftFrames: Number(shiftFrames) || 0, delivery: String(delivery || ''), direction: String(direction || '').slice(0, 4000),
      waitForIngest: waitForIngest !== false,
      // started from card ingest (step 6): wait for that copy to finish, not for 10 quiet minutes
      waitForCards: Boolean(waitForCards),
      ...(syncOnly && !webinar ? { syncOnly: true } : {}),
      // no mixer or ATEM audio: Prep may use a camera's own sound (else it stops)
      ...(!syncOnly && !webinar && noMixer === 'camera' ? { noMixer } : {}),
      ...(webinar ? { webinar: { files, script: webinar.script ? String(webinar.script) : null } } : {}),
      status: 'queued', phase: null, done: {}, error: null, result: null, addedAt: now() };
    eng.saveHeadless(name, it);
    q.items.push(it);
    changed();
    return state();
  }

  /** What Prep needs of the first run's day file to put its clips back where they were. */
  const redoDay = (day) => Object.fromEntries(['folder', 'start_tc', 'frame_sec', 'angles', 'punch', 'picture_clips', 'picture_check', 'atem'].map((k) => [k, day[k]]));

  /** Redo: some of a planned shoot's videos again, as a small shoot of its own, with what's in the footage
   *  folder now (late mixer files, a missing card). videos = their ids or names. The first run and its
   *  timelines stay; the new ones are named "<video> redo". Prep reads redo_<label>.json (prepare_folder.py). */
  function redo({ label, project, videos = [] } = {}) {
    const it = find(label, project);
    if (!it) throw new Error('That shoot is gone from the list');
    if (holds(it.label, it.project)) throw new Error(`${it.label} is in the background run — wait for it, or stop the run`);
    if (it.syncOnly) throw new Error(`${it.label} is synced only: it has no videos to redo`);
    if (it.webinar) throw new Error(`${it.label} is a webinar: start it over instead`);
    const dir = eng.runDirOf(it);
    const day = dir && readDay(path.join(dir, `day_${it.label}.json`));
    const found = dir && readDay(path.join(dir, `videos_${it.label}.json`));
    if (!day || !found || !Array.isArray(found.videos)) throw new Error(`${it.label}'s run files aren't in ${dir || 'its run folder'}`);
    const picked = found.videos.filter((v) => videos.includes(v.id) || videos.includes(v.name));
    if (!picked.length) throw new Error('Pick the videos to redo');
    // names no other redo of this shoot has (Build needs its own timeline names)
    const taken = new Set([...found.videos.map((v) => v.name), ...q.items.filter((x) => x.folder === it.folder).flatMap((x) => (x.redo ? x.redo.names : []))]);
    const nameOf = (v) => {
      const base = `${v.name.replace(/ redo(?: \d+)?$/, '')} redo`;
      let name = base;
      for (let k = 2; taken.has(name); k += 1) name = `${base} ${k}`;
      taken.add(name);
      return name;
    };
    const list = picked.map((v) => ({ from: v.from, to: v.to, name: nameOf(v), code: v.code || null }));
    const root = it.redo ? it.redo.of : it.label;
    const what = picked.length > 3 ? `${picked.length}_videos` : picked.map((v) => v.name.replace(/ redo(?: \d+)?$/, '')).join('_');
    const base = eng.sanitizeLabel(`${eng.sanitizeLabel(`${root.slice(0, 24)}_${what}`).slice(0, 38)}_redo`);   // a label holds 48
    const dirOf = (l) => eng.runDirOf({ ...it, label: l });
    let name = base;
    for (let k = 2; q.items.some((x) => x.label === name) || fs.existsSync(dirOf(name)); k += 1) name = `${base}_${k}`;
    const file = path.join(dirOf(name), `redo_${name}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ of: it.label, videos: list,
      day: redoDay(day) }, null, 1), 'utf8');
    try {
      add({ ...it, label: name, waitForIngest: false, waitForCards: false });
    } catch (err) {
      fs.rmSync(path.dirname(file), { recursive: true, force: true });
      throw err;
    }
    const made = q.items[q.items.length - 1];
    made.redo = { of: root, names: list.map((v) => v.name) };
    changed();
    return made.label;
  }

  const frameOf0 = (day) => Math.round((day.tc_start_sec * day.frame_sec[1]) / day.frame_sec[0]);   // its first frame, on the shoot's clock

  /** The videos of this footage folder that are built (the first run's, its redos', earlier Add new footage), in
   *  frames on the shoot's clock. */
  function builtVideos(folder) {
    const out = [];
    for (const it of q.items) {
      if (it.folder !== folder || !(it.built && it.built.ok) || it.syncOnly || it.webinar) continue;
      const dir = eng.runDirOf(it);
      const day = dir && readDay(path.join(dir, `day_${it.label}.json`));
      const v = dir && readDay(path.join(dir, `videos_${it.label}.json`));
      if (!day || !v) continue;
      const at = frameOf0(day);
      for (const x of v.videos || []) out.push({ name: x.name, code: x.code || null, from: x.from + at, to: x.to + at, include: x.include !== false });
    }
    return out;
  }

  /** Add new footage: a built shoot's folder has clips it didn't have (the ATEM's "<Session> 2"). Its videos are
   *  found again — free: cameras, slate and the first run's words — and the ones not built yet are offered
   *  (status 'pick'). pickMore then runs only those, as a Redo does. The first run isn't touched. */
  function more({ label, project } = {}) {
    const it = find(label, project);
    if (!it) throw new Error('That shoot is gone from the list');
    if (!(it.built && it.built.ok)) throw new Error(`${it.label} isn't built yet: use Start over`);
    if (it.syncOnly || it.webinar || it.redo) throw new Error('Open the shoot it came from');
    if (q.items.some((x) => x.more && x.more.scan && x.more.of === it.label && x.folder === it.folder)) throw new Error('Its new footage is already being looked at: see the list');
    const dir = eng.runDirOf(it);
    const has = (n) => dir && fs.existsSync(path.join(dir, `${n}_${it.label}.json`));
    const day = has('day') && readDay(path.join(dir, `day_${it.label}.json`));
    if (!day || !has('words') || !has('videos')) throw new Error(`${it.label}'s run files aren't in ${dir || 'its run folder'}`);
    const base = eng.sanitizeLabel(`${it.label.slice(0, 40)}_new`);
    let name = base;
    for (let k = 2; q.items.some((x) => x.label === name) || fs.existsSync(eng.runDirOf({ ...it, label: name })); k += 1) name = `${base}_${k}`;
    const to = eng.runDirOf({ ...it, label: name });
    fs.mkdirSync(to, { recursive: true });
    fs.writeFileSync(path.join(to, `redo_${name}.json`), JSON.stringify({ of: it.label, scan: true, day: { ...redoDay(day), atem: day.atem || [] } }, null, 1), 'utf8');
    try {
      add({ ...it, label: name, waitForIngest: scanFolder(it.folder).copying > 0, waitForCards: false });
    } catch (err) {
      fs.rmSync(to, { recursive: true, force: true });
      throw err;
    }
    const made = q.items[q.items.length - 1];
    made.more = { of: it.label, scan: true, found: null };
    made.redo = { of: it.label, names: [] };
    changed();
    return made.label;
  }

  /** The scan's Prep is done: the first run's words and the editor's joins, moved onto its frames. */
  function seedScan(it) {
    const [from, to] = [eng.runDirOf({ ...it, label: it.more.of }), eng.runDirOf(it)];
    const old = readDay(path.join(from, `day_${it.more.of}.json`));
    const words = readDay(path.join(from, `words_${it.more.of}.json`));
    const vids = readDay(path.join(from, `videos_${it.more.of}.json`));
    const day = readDay(path.join(to, `day_${it.label}.json`));
    if (!old || !words || !vids || !day) throw new Error(`${it.more.of}'s run files aren't in ${from}`);
    const d = frameOf0(old) - frameOf0(day);
    const put = (n, x) => {
      const f = path.join(to, `${n}_${it.label}.json`);
      fs.writeFileSync(f, JSON.stringify(x), 'utf8');
      return f;
    };
    put('words', { ...words, label: it.label, words: (words.words || []).map((w) => ({ ...w, s: w.s + d, e: w.e + d })) });
    const seed = put('videos', { label: it.label, videos: [], batch: null, offset: vids.offset, firstCode: vids.firstCode || '',
      joins: (vids.joins || []).map((r) => r.map((x) => x + d)), marks: (vids.marks || []).map((r) => r.map((x) => x + d)) });
    fs.utimesSync(seed, new Date(0), new Date(0));     // older than the words: Find videos runs
  }

  /** What the scan found, next to what's built → rows for the editor. state: built | out (left out of the first
   *  build) | changed (was: the built one it was part of) | new. pick: touches the new footage. */
  function compareScan(it, snap) {
    const near = 3 * snap.day.frame_sec[1] / snap.day.frame_sec[0];
    const at = frameOf0(snap.day);
    const built = builtVideos(it.folder);
    const added = (snap.day.added || []).map((c) => ({ from: c.from + at, to: c.to + at }));
    const over = (a, b) => Math.min(a.to, b.to) - Math.max(a.from, b.from);
    const fresh_ = (v) => added.some((c) => over(v, c) > near);
    return snap.videos.videos.map((v) => {
      const x = { from: v.from + at, to: v.to + at };
      const row = { name: v.name, code: v.code || null, kind: v.kind, minutes: v.minutes, ...x, pick: false };
      const same = built.filter((b) => b.code === row.code && Math.abs(b.from - x.from) <= near && Math.abs(b.to - x.to) <= near);
      if (same.length) return { ...row, state: same.some((b) => b.include) ? 'built' : 'out' };
      const was = built.filter((b) => b.include && over(b, x) >= (x.to - x.from) / 2).sort((a, b) => over(b, x) - over(a, x))[0];
      return { ...row, state: was ? 'changed' : 'new', ...(was ? { was: was.name } : {}), pick: fresh_(x) || Boolean(was && fresh_(was)) };
    });
  }

  /** The editor picked: only these are synced, transcribed, planned and built. videos = the rows' names. */
  function pickMore({ label, project, videos = [] } = {}) {
    const it = find(label, project);
    if (!it || !it.more) throw new Error('That shoot is gone from the list');
    if (it.status !== 'pick' || !it.more.found) throw new Error('Nothing to pick');
    guardFree(it);
    const rows = it.more.found.filter((v) => videos.includes(v.name));
    if (!rows.length) throw new Error('Pick the videos to cut');
    const dir = eng.runDirOf(it);
    const day = readDay(path.join(eng.runDirOf({ ...it, label: it.more.of }), `day_${it.more.of}.json`));
    if (!day) throw new Error(`${it.more.of}'s run files aren't in its run folder`);
    const at = frameOf0(day);
    const taken = new Set([...builtVideos(it.folder).map((v) => v.name), ...q.items.filter((x) => x !== it && x.folder === it.folder).flatMap((x) => (x.redo ? x.redo.names : []))]);
    const list = rows.map((v) => {
      let name = v.name;
      const base = `${v.name.replace(/ redo(?: \d+)?$/, '')} redo`;
      for (let k = 1; taken.has(name); k += 1) name = k === 1 ? base : `${base} ${k}`;
      taken.add(name);
      return { from: v.from - at, to: v.to - at, name, code: v.code };
    });
    fs.writeFileSync(path.join(dir, `redo_${it.label}.json`), JSON.stringify({ of: it.more.of, videos: list, day: redoDay(day) }, null, 1), 'utf8');
    for (const n of ['day', 'words', 'videos', 'slate']) fs.rmSync(path.join(dir, `${n}_${it.label}.json`), { force: true });   // the scan's own
    it.more = { of: it.more.of, scan: false };
    it.redo = { of: it.redo.of, names: list.map((v) => v.name) };
    Object.assign(it, { status: 'queued', phase: null, error: null, result: null, done: { wait: true } });
    changed();
    return it.label;
  }

  function remove({ label, project } = {}) {
    const it = find(label, project);
    if (!it) return state();
    if (it.status !== 'queued') guardFree(it);      // not started yet: the run just passes it by
    q.items = q.items.filter((x) => x !== it);
    changed();
    return state();
  }

  /** Done with a shoot: it leaves the working list (Run and Build all pass it by). Nothing on disk changes. */
  function finish({ label, project, done = true } = {}) {
    const it = find(label, project);
    if (!it) throw new Error('That shoot is gone from the list');
    if (done) guardFree(it);
    it.finishedAt = done ? now() : null;
    changed();
    return state();
  }

  /** A shoot belongs to no Resolve project until it's built: its files go to the one it's built into (or opened in).
   *  moveFiles carries its run folder across first; if that fails the shoot stays where it was. */
  function move({ label, project, to, building = false } = {}, moveFiles) {
    const it = find(label, project);
    if (!it) throw new Error('That shoot is gone from the list');
    if (!to || it.project === to) return state();
    if (!building) guardFree(it);                   // Build itself brings it in
    if (it.built && it.built.ok) throw new Error(`${it.label} is already built in ${it.project}`);
    if (it.status === 'planning') throw new Error(`${it.label}'s plans aren't back yet — move it once they are`);
    if (!eng.hasRunFolder(to)) throw new Error(noRunFolder(to));
    if (find(label, to)) throw new Error(`${label} is already in the list for ${to}`);
    moveFiles(it, to);
    it.project = to;
    delete it.built;                                // a Build that failed, in the old project
    eng.saveHeadless(it.label, it);
    changed();
    return state();
  }

  /** The run's files moved or gone (the run folder was archived with the shoot, 2026-12-15): say where they
   *  should be. Going on would quietly start over from Prep in a new, empty folder. */
  function needFiles(it, f) {
    const dir = eng.runDirOf ? eng.runDirOf(it) : null;
    if (!eng.hasRunFolder(it.project)) throw new Error(`Run folder not found: ${dir || it.project} — put it back, then Continue`);
    if (!it.force && it.done && it.done.prep && f && f.day && !fs.existsSync(f.day)) {
      throw new Error(`${it.label}'s run files aren't in ${dir || path.dirname(f.day)} — put them back, then Continue (Start over makes them again)`);
    }
  }

  function readDay(file) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
  }

  /** After a re-Prep that kept the same mics, Transcribe and Find videos stay done (their files are
   *  marked newer); Find videos runs again, and the engine drops plans made for another angle layout. */
  function keepTranscript(f, before) {
    const after = readDay(f.day);
    if (!before || !after || JSON.stringify(before.mics || []) !== JSON.stringify(after.mics || [])) return false;
    const t = new Date(Math.max(Date.now(), mtime(f.day) || 0) + 1000);
    if (f.words && fs.existsSync(f.words)) fs.utimesSync(f.words, t, t);
    const older = new Date(t.getTime() - 2000);      // Find videos runs again (it re-plans a changed layout)
    if (f.videos && fs.existsSync(f.videos)) fs.utimesSync(f.videos, older, older);
    return true;
  }

  function fresh(phase, f, it) {
    const day = mtime(f.day);
    if (phase === 'wait') return Boolean(day) || Boolean(it.done && it.done.wait);
    // a day file from before the punch-in angle (1.2.244) is made again: its plans cut to the wrong close-up
    // so is one that took a camera's sound without checking it had any (before 1.2.253)
    if (phase === 'prep') {
      const d = readDay(f.day) || {};
      return Boolean(day) && !it.force && d.punch !== undefined && !(d.audio_source === 'camera' && d.sound_levels === undefined);
    }
    const words = mtime(f.words);
    if (phase === 'transcribe') return Boolean(day && words && words >= day);
    const vids = mtime(f.videos);
    if (phase === 'videos') return !(it.more && it.more.scan) && Boolean(words && vids && vids >= words);   // a scan ends with its list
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
      await collectSent();                            // another shoot's plans may be back meanwhile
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
      await collectSent();
      await sleep(30 * 1000);
    }
  }

  function costLimit() {
    const v = Number(((getPrefs() || {}).cutThrough || {}).costLimitUsd);
    return Number.isFinite(v) && v > 0 ? v : COST_LIMIT_USD;
  }

  /** Asks Anthropic once about every batch that was sent, and collects the ended ones (refreshBatch does both).
   *  Called between steps and while waiting, so a shoot is ready to build as soon as its plans are back. */
  let askedAt = -Infinity;
  async function collectSent({ always = false } = {}) {
    if (!always && now() - askedAt < BATCH_ASK_MS) return;
    const open = q.items.filter((it) => it.status === 'planning' && !it.finishedAt);
    if (!open.length) return;
    askedAt = now();
    const before = current;
      for (const it of open) {
        if (stopping) return;
        let snap;
        try {
          needFiles(it, null);
          eng.useProject(it.project);
          eng.select({ mc: it.folder, label: it.label, source: 'folder' });
          snap = eng.snapshot();
          needFiles(it, snap.files);
          const b0 = snap.videos && snap.videos.batch;
          if (!b0 || b0.id !== it.batchId) throw new Error('The sent batch is gone from this run');
          current = { label: it.label, phase: 'plan' };
          snap = b0.collected ? snap : await eng.refreshBatch();
          const b = snap.videos && snap.videos.batch;
          if (b && b.collected) {
            it.result = { ...(it.result || {}), batch: 'collected', ...planned(snap) };
            if (it.result.failed) it.result.notes = [...(it.result.notes || []), `${it.result.failed} video${it.result.failed === 1 ? '' : 's'} couldn't be planned`];
            it.done = { ...it.done, plan: true };
            it.status = 'ready';
            it.phase = 'plan';
          } else if (b && !BATCH_LIVE.includes(b.status) && b.status !== 'ended') {
            throw new Error(`The batch ${b.status}`);
          }
        } catch (err) {
          if (!offline(err)) {                        // no connection just now: the batch is still there, ask again later
            it.status = 'failed';
            it.phase = 'plan';
            it.error = (err && err.message) || String(err);
          }
        } finally {
          current = before;
          changed();
          shootDone(it);
        }
      }
  }

  /** Nothing left to run: wait for the batches still at Anthropic. */
  async function collectAll() {
    for (;;) {
      if (stopping || !q.items.some((it) => it.status === 'planning' && !it.finishedAt)) return;
      await collectSent({ always: true });
      if (q.items.some((it) => it.status === 'queued' && !it.finishedAt)) return;   // a shoot added meanwhile goes first
      if (q.items.some((it) => it.status === 'planning' && !it.finishedAt) && !stopping) await sleep(BATCH_WAIT_MS);
    }
  }

  /** Build all (step 7): what Build did for a shoot — ok, error, when. A failed one is tried again next time. */
  function markBuilt(label, info, project) {
    const it = find(label, project);
    if (!it) return;
    it.built = { ...info, at: now() };
    it.finishedAt = null;                           // built again: back on the working list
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
    needFiles(it, null);
    eng.useProject(it.project);
    eng.select({ mc: it.folder, label: it.label, source: 'folder' });
    let snap = eng.snapshot();
    needFiles(it, snap.files);
    if (fresh(phase, snap.files, it)) {
      it.done = { ...it.done, [phase]: true };
      return;
    }
    it.status = 'running';
    it.phase = phase;
    current = { label: it.label, phase };
    changed();
    if (phase === 'wait') {
      if (it.webinar) {
        const sizes = it.webinar.files.map((f) => { try { return fs.statSync(f).size; } catch (_) { throw new Error(`Recording not found: ${f}`); } });
        it.result = { ...(it.result || {}), waiting: { files: sizes.length, gb: Math.round(sizes.reduce((a, b) => a + b, 0) / 1e8) / 10, quietFor: 0 } };
      } else if (it.waitForCards) await waitCards(it);
      else if (it.waitForIngest === false) {       // footage already in: start now
        if (!scanFolder(it.folder).files) throw new Error('The shoot folder is empty');
      } else await waitQuiet(it);
    } else if (phase === 'prep') {
      const before = snap.files && snap.files.day ? readDay(snap.files.day) : null;
      snap = await eng.runPrep({});
      const scan = it.more && it.more.scan;
      if (snap.steps.prep.status === 'done') { if (scan) seedScan(it); else keepTranscript(snap.files, before); }
      it.force = false;
      if (snap.steps.prep.status !== 'done') throw new Error(snap.steps.prep.error || `Prep ${snap.steps.prep.status}`);
      const mixer = (snap.day && snap.day.mixer) || {};
      it.result = { ...(it.result || {}), skips: (mixer.takes || []).reduce((n, t) => n + ((t.skips || []).length), 0),
        noLtc: (mixer.takes || []).filter((t) => t.error).length, audio: snap.day && snap.day.audio_source,
        notes: [...((snap.day && snap.day.notes) || [])] };
      if (it.webinar) it.result.lengthMin = snap.day && snap.day.length_sec ? snap.day.length_sec / 60 : null;
      if (it.syncOnly) {
        const num = (a) => Number(/\d+$/.exec(a) || 0);
        Object.assign(it.result, { cameras: [...((snap.day && snap.day.angles) || [])], lengthMin: snap.day && snap.day.length_sec ? snap.day.length_sec / 60 : null,
          mics: [...new Set(((snap.day && snap.day.mics) || []).map((m) => m.angle))].sort((a, b) => num(a) - num(b)) });
      }
    } else if (phase === 'transcribe') {
      snap = await eng.runTranscribe({});
      // Build's listening pass shares the graphics card: if memory ran out, wait for Build and try once more
      const st = snap.steps.transcribe;
      if (st.status === 'failed' && /out of memory/i.test([st.error, ...(st.report || [])].join('\n')) && eng.building && eng.building()) {
        while (eng.building() && !stopping) await sleep(15 * 1000);
        if (!stopping) snap = await eng.runTranscribe({});
      }
      if (snap.steps.transcribe.status !== 'done') throw new Error(snap.steps.transcribe.error || `Transcribe ${snap.steps.transcribe.status}`);
    } else if (phase === 'videos' && it.webinar) {
      // one timeline per chapter of the script, or per slide number said out loud, or one for the whole read
      snap = await eng.setManuscript({ file: it.webinar.script || null, replan: true });
      const list = (snap.videos && snap.videos.videos) || [];
      if (!list.length) throw new Error('Nothing found to cut');
      const notes = [...((snap.day && snap.day.notes) || []), ...list.flatMap((v) => v.flags || [])];
      const said = list.map((v) => Number((/^Slide (\d+)/.exec(v.name) || [])[1])).filter(Boolean);
      if (!it.webinar.script && !said.length) notes.push('No slide numbers said out loud: one timeline');
      const missed = [];
      for (let n = said[0]; n < said[said.length - 1]; n += 1) if (!said.includes(n)) missed.push(n);
      if (missed.length) notes.push(`Slide${missed.length === 1 ? '' : 's'} ${missed.join(', ')} not said out loud: in the timeline before`);
      it.result = { ...(it.result || {}), videos: list.length, noCode: 0, notes };
    } else if (phase === 'videos') {
      if (it.more && it.more.scan && !fs.existsSync(snap.files.words)) seedScan(it);   // stopped right after Prep
      // two slate sources: LPOS's slate log and the Camera 6 read. Either one names the videos; the run
      // stops only when both fail (Jordan 2026-12-14) — renaming every video by hand is worse than Run again
      const notes = [...((it.result && it.result.notes) || [])].filter((x) => !/no slate code|^Slate (log|angle) not read/.test(x));
      const why = (err) => (err && err.message) || String(err);
      const stop = (detail) => new Error(`Slate not read (${detail}): connect LPOS, then Continue — Prep and Transcribe are kept`);
      if (snap.day && snap.day.only) {
        snap = await eng.findVideos({ noSlate: true });                  // Redo: the videos are known, names and all
      } else if (snap.slateAngle) {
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
            snap = await eng.findVideos({ requireLpos: true });
          } catch (err) {
            throw stop(`Camera 6: ${why(visualErr)}; LPOS: ${why(err)}`);
          }
          notes.push(`Slate angle not read (${why(visualErr)}): named from the LPOS slate log`);
        }
      } else {
        try {
          snap = await eng.findVideos({ requireLpos: true });
        } catch (err) {
          throw stop(`LPOS: ${why(err)}; no Camera 6`);
        }
      }
      const list = (snap.videos && snap.videos.videos) || [];
      if (!list.length) throw new Error('No videos found');
      const noCode = list.filter((v) => !v.code && !v.fromMarker && !v.marked).length;
      if (noCode) notes.push(`${noCode} recording${noCode === 1 ? '' : 's'} with no slate code: named no-code_1${noCode > 1 ? '…' : ''}`);
      it.result = { ...(it.result || {}), videos: list.length, noCode, notes };
      if (it.more && it.more.scan) {
        it.more = { ...it.more, found: compareScan(it, snap) };
        throw new Pick('Pick the videos to cut');
      }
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

  /** A planned, unbuilt shoot whose day file predates the punch-in angle (1.2.244): run it again. */
  function outdated(it) {
    if (it.built || it.finishedAt || it.status === 'planning' || lockedBy(it)) return false;
    try {
      eng.useProject(it.project);
      eng.select({ mc: it.folder, label: it.label, source: 'folder' });
      const f = eng.snapshot().files || {};
      const day = f.day && readDay(f.day);
      return Boolean(day) && day.punch === undefined;
    } catch { return false; }
  }

  /** Start over: every step again, except waiting for a copy that has finished. */
  const fromTop = (it) => ({ force: true, done: it.done && it.done.wait ? { wait: true } : {} });

  let runPromise = null;
  /** label: one shoot goes on from where it stopped; every step whose files are there is kept, and plans
   *  already sent are collected, not sent again. restart: it starts over from Prep instead (the transcript
   *  is kept when the sound didn't change). */
  function run({ label, restart = false } = {}) {
    if (running) {
      // the list is going: this shoot joins it
      const it = label && find(label);
      if (!it) throw new Error('A background run is going — stop it first');
      guardFree(it);
      if (it.built) throw new Error(`${it.label} is built already`);
      Object.assign(it, { status: 'queued', phase: null, error: null, finishedAt: null, ...(restart ? fromTop(it) : {}) });
      changed();
      return state();
    }
    if (!q.items.length) throw new Error('Add a shoot folder first');
    if (eng.busy()) throw new Error(`${eng.busy()} is still running`);
    // Build (or a step on the page) has one of these shoots
    const held = q.items.find((it) => lockedBy(it) && (it.label === label || (!KEPT.includes(it.status) && !it.finishedAt)));
    if (held) throw new Error(`${held.label}: ${lockedBy(held)} is still running`);
    const again = new Set(q.items.filter((it) => (it.label === label ? !it.built : !it.finishedAt && (!KEPT.includes(it.status) || outdated(it)))).map((it) => it.label));
    running = true;
    stopping = false;
    askedAt = -Infinity;
    q.error = null;
    q.endedAt = null;
    q.items = q.items.map((it) => (!again.has(it.label) && (KEPT.includes(it.status) || it.finishedAt) ? it
      : { ...it, status: 'queued', phase: null, error: null, finishedAt: null, ...(restart && it.label === label && !it.built ? fromTop(it) : {}) }));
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
        if (!q.items.includes(it) || it.finishedAt || ['failed', 'ready', 'approve', 'planning'].includes(it.status)) continue;
        const phases = phasesOf(it);
        for (const phase of phases) {
          if (stopping) break;
          try {
            await runPhase(it, phase);
            it.status = phase === 'plan' ? (it.done && it.done.plan ? 'ready' : 'planning') : phase === phases[phases.length - 1] ? 'ready' : 'waiting';
            it.phase = phase;
          } catch (err) {
            if (stopping) { it.status = 'stopped'; it.error = null; break; }
            if (err instanceof Pick) { it.status = 'pick'; it.phase = phase; it.error = null; break; }
            if (err instanceof Hold) { it.status = 'approve'; it.phase = phase; it.error = err.message; break; }
            it.status = 'failed';
            it.phase = phase;
            it.error = (err && err.message) || String(err);
            break;
          } finally {
            current = null;
            changed();
            shootDone(it);
          }
          await collectSent();                        // a shoot sent earlier may be planned by now
        }
      }
      await collectAll();
      } while (!stopping && q.items.some((it) => it.status === 'queued' && !it.finishedAt));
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
          const open = q.items.filter((it) => !it.finishedAt);
          onEnded({ total: open.length, ready: open.filter((it) => it.status === 'ready').length,
            failed: open.filter((it) => it.status === 'failed').length,
            pick: open.filter((it) => it.status === 'pick').map((it) => it.label),
            approve: open.filter((it) => it.status === 'approve').map((it) => ({ label: it.label, estimate: (it.result || {}).estimate })) });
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

  return { state, add, remove, finish, move, redo, more, pickMore, run, stop, approve, markBuilt, holds, isRunning: () => running, whenIdle: () => runPromise || Promise.resolve() };
}

module.exports = { createHeadless, scanFolder, atemMissing, checkAtem, probeTakes, wavLevels, PHASES };
