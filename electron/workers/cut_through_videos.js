'use strict';
/**
 * Cut-through: find the videos in a day multicam (pure functions, no I/O).
 *
 *   day_<LABEL>.json recordings (Prep: where the cameras rolled, from every angle's clips)
 *   + LPOS slate notes (J-codes typed live, on the LPOS server's clock)
 *   + slate-angle reads (slate_<LABEL>.json, cut_through_slate.js), which win over the notes
 *   + words_<LABEL>.json (to put a split in a pause, and to say who talks)
 *   → videos: [{ id, name, code, from, to, gaps, kind, talker, flags, ... }] in multicam frames.
 *
 * Rules (Jordan 2026-11-05/06):
 *   - Recording starts and stops come from the footage (frame-exact). A J-code change inside a
 *     recording also starts a new video, at the longest pause just before the note (codes are
 *     typed late).
 *   - The same J-code across a stop = one video with a restart (the gap is cut out); flagged.
 *   - Where the slate screen was read off the footage, that read wins over the typed notes
 *     (mergeReads); the notes fill in where it wasn't. Flags only (no J-code, short, few words,
 *     J-code again later = an earlier take). Nothing is ever unticked by default.
 *   - Solo vs conversation per video, from who talks in it.
 *   - A range the editor marked (In/Out in Resolve) is exactly one video, whatever the slate says:
 *     for a conversation with no J-codes (2026-11-19). It wins over joins.
 *   - Marker spans (2026-12-01): duration markers on the multicam clip. When there are any, the
 *     videos are ONLY those spans (and any In/Out marks), each named by its marker — for a day
 *     with no slate (stage talks) or to recut just one or two sections of a multicam.
 */

const SPLIT_LOOKBACK_SEC = 45;      // a code typed up to this long after the video began
const SPLIT_LOOKAHEAD_SEC = 5;
const START_GRACE_SEC = 20;         // a code typed this soon after rolling names the recording
const SHORT_SEC = 20;
const FEW_WORDS = 25;
const SPEAKER_SHARE = 0.15;         // a mic with this share of the words is a speaker in the video
const SPEAKER_MIN_WORDS = 20;

const { frameSec, totalFrames, tcClock, frameToTc, median } = require('./cut_through_util');

/** Prep's recordings in frames; a day prepped before recordings existed = one recording. */
function recordingsOf(day) {
  const fs_ = frameSec(day);
  const recs = (day.recordings || []).map((r) => [Math.round(r.from_sec / fs_), Math.round(r.to_sec / fs_)]).filter(([a, b]) => b > a);
  return recs.length ? recs : [[0, totalFrames(day)]];
}

/** "HH:MM:SS:FF" (LPOS slate, frames counted from milliseconds) → seconds of the day. */
function slateSeconds(ts) {
  const m = /^(\d{1,2}):(\d{2}):(\d{2})(?::(\d{1,2}))?$/.exec(String(ts || '').trim());
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) + (m[4] ? Number(m[4]) / 24 : 0);
}

/** Multicam frame ↔ its timecode in seconds (the label time Resolve shows; TOD on an ATEM day). */
function tcSecOfFrame(day, f) {
  const { nominal, first } = tcClock(day);
  return (first + f) / nominal;
}

function frameOfTcSec(day, sec) {
  const { nominal, first } = tcClock(day);
  return Math.round(sec * nominal) - first;
}

/**
 * Cameras whose timecode isn't the time of day at all (Shoemaker 2026-12-14: 14 h 50 m 49 s behind): no
 * whole-hour shift puts the ATEM notes on the recording edges. The pattern of starts and stops still fits in one
 * place: the shift that puts the logged start AND stop of the most recordings within a few seconds of theirs.
 * Needs two recordings or more, and no other shift as good; else null. → { offsetSec, matched }
 */
const EDGE_SEC = 4;
function anyOffset(recs, atem) {
  const starts = atem.filter((x) => !/stop/i.test(x.text));
  const stops = atem.filter((x) => /stop/i.test(x.text));
  const at = (shift) => {
    const diffs = [];
    let whole = 0;
    for (const [a, b] of recs) {
      const s = starts.map((x) => a - x.t - shift).filter((d) => Math.abs(d) <= EDGE_SEC);
      const e = stops.map((x) => b - x.t - shift).filter((d) => Math.abs(d) <= EDGE_SEC);
      if (s.length && e.length) { whole += 1; diffs.push(...s, ...e); }
    }
    return { shift, whole, diffs };
  };
  const tries = recs.flatMap(([a]) => starts.map((x) => at(a - x.t)));
  const best = tries.reduce((m, t) => (!m || t.whole > m.whole || (t.whole === m.whole && t.diffs.length > m.diffs.length) ? t : m), null);
  if (!best || best.whole < 2 || tries.some((t) => t.whole === best.whole && Math.abs(t.shift - best.shift) > 2 * EDGE_SEC)) return null;
  return { offsetSec: Math.round((best.shift + median(best.diffs)) * 10) / 10, matched: best.diffs.length };
}

/**
 * The slate's clock vs the multicam's timecode. The LPOS server may run on another time zone and
 * its clock sits a couple of seconds off the cameras', so: whole hours = the shift that puts the
 * most J-codes inside a recording; seconds = the median distance from an "ATEM" note to the
 * recording start (or stop) it logged. Returns { offsetSec, hours, seconds, matched }.
 */
function slateOffset(day, notes) {
  const recs = recordingsOf(day).map(([a, b]) => [tcSecOfFrame(day, a), tcSecOfFrame(day, b)]);
  const codes = notes.filter((n) => n.code && n.code !== 'ATEM').map((n) => slateSeconds(n.timestamp)).filter((x) => x !== null);
  const atem = notes.filter((n) => n.code === 'ATEM').map((n) => ({ t: slateSeconds(n.timestamp), text: String(n.note || '') })).filter((x) => x.t !== null);
  const wrap = (x) => ((x % 86400) + 86400) % 86400;
  const inside = (t) => recs.some(([a, b]) => t >= a - 60 && t <= b + 60);
  let best = { hours: 0, hits: -1 };
  for (let h = -14; h <= 14; h += 1) {
    const hits = codes.filter((t) => inside(wrap(t + h * 3600))).length + atem.filter((x) => inside(wrap(x.t + h * 3600))).length;
    if (hits > best.hits || (hits === best.hits && Math.abs(h) < Math.abs(best.hours))) best = { hours: h, hits };
  }
  const diffs = [];
  for (const x of atem) {
    const t = wrap(x.t + best.hours * 3600);
    const stop = /stop/i.test(x.text);
    const edges = recs.map(([a, b]) => (stop ? b : a));
    const near = edges.map((e) => e - t).filter((d) => Math.abs(d) <= 30).sort((p, q) => Math.abs(p) - Math.abs(q))[0];
    if (near !== undefined) diffs.push(near);
  }
  const seconds = diffs.length ? Math.round(median(diffs) * 10) / 10 : 0;
  // a chance hit or two on a whole hour doesn't beat a pattern that fits more of the notes
  const any = anyOffset(recs, atem);
  if (any && any.matched > diffs.length && Math.abs(any.offsetSec - best.hours * 3600 - seconds) > 30) {
    const hours = Math.trunc(any.offsetSec / 3600) || 0;
    return { offsetSec: any.offsetSec, hours, seconds: Math.round((any.offsetSec - hours * 3600) * 10) / 10, matched: any.matched,
      codesInside: codes.filter((t) => inside(wrap(t + any.offsetSec))).length + atem.filter((x) => inside(wrap(x.t + any.offsetSec))).length };
  }
  return { offsetSec: best.hours * 3600 + seconds, hours: best.hours, seconds, matched: diffs.length, codesInside: Math.max(0, best.hits) };
}

/**
 * The slate's shoot days: one slate tab plus the untabbed rows (LPOS's ATEM rows never carry a tab),
 * split again where the row's date changes (rows since 2026-11-10) or the time of day jumps
 * backwards (several days in one tab, or no tabs). Each day = its notes in order.
 */
function shootDays(notes) {
  const all = notes || [];
  const tabs = [...new Set(all.map((n) => n.tabId).filter(Boolean))];
  const byTab = new Map(tabs.length ? tabs.map((t) => [t, all.filter((n) => !n.tabId || n.tabId === t)]) : [['', all]]);
  const runs = [];
  for (const list of byTab.values()) {
    let last = null;
    let lastDate = null;
    runs.push([]);
    for (const n of list) {
      const t = slateSeconds(n.timestamp);
      const newDate = n.date && lastDate && n.date !== lastDate;
      if (newDate || (t !== null && last !== null && t < last - 60)) runs.push([]);
      runs[runs.length - 1].push(n);
      if (t !== null) last = t;
      if (n.date) lastDate = n.date;
    }
  }
  return runs.filter((r) => r.length);
}

const isCode = (n) => n.code && n.code !== 'ATEM' && String(n.code).trim();
/** Better fit to the multicam's recordings: more ATEM start/stop rows on a recording edge, then more codes inside. */
const fitsBetter = (a, b) => !b || a.matched > b.matched || (a.matched === b.matched && a.codesInside > b.codesInside);

/**
 * No first code typed: the shoot day whose slate fits this multicam's recordings best, so another
 * day logged on the same times of day can't put its codes here. Returns { notes, date, days, sure }:
 * sure = the best day lines up with at least one recording edge and beats every other day.
 * One day (or none with codes) = the notes as they are.
 */
function pickShootDay(day, notes) {
  const days = shootDays(notes).filter((r) => r.some(isCode));
  if (days.length <= 1) return { notes: notes || [], date: (days[0] || []).map((n) => n.date).find(Boolean) || null, days: days.length, sure: true };
  let best = null;
  let second = null;
  for (const run of days) {
    const fit = slateOffset(day, run);
    if (fitsBetter(fit, best && best.fit)) { second = best; best = { notes: run, fit }; } else if (fitsBetter(fit, second && second.fit)) second = { notes: run, fit };
  }
  const tie = second && second.fit.matched === best.fit.matched && second.fit.codesInside === best.fit.codesInside;
  return { notes: best.notes, date: best.notes.map((n) => n.date).find(Boolean) || null, days: days.length,
    sure: best.fit.matched > 0 && !tie };
}

/**
 * "This multicam starts at H6": only that shoot day's notes, from H6 on. If the code is on several
 * days, the day that fits the multicam's recordings best; ties = the earliest. The ATEM notes just
 * before the code stay (they set the clock offset). null = not found.
 */
function notesFrom(day, notes, firstCode) {
  const want = String(firstCode || '').trim().toLowerCase();
  if (!want) return null;
  let best = null;
  for (const run of shootDays(notes)) {
    let i = run.findIndex((n) => String(n.code || '').trim().toLowerCase() === want);
    if (i < 0) continue;
    while (i > 0 && run[i - 1].code === 'ATEM') i -= 1;
    const picked = run.slice(i);
    const fit = slateOffset(day, picked);
    if (!best || fit.matched > best.fit.matched || (fit.matched === best.fit.matched && fit.codesInside > best.fit.codesInside)) best = { notes: picked, fit };
  }
  return best ? best.notes : null;
}

/** J-code notes → [{ frame, code }] on the multicam (offset applied), in order. */
function codeEvents(day, notes, offsetSec) {
  const wrap = (x) => ((x % 86400) + 86400) % 86400;
  return notes
    .filter((n) => n.code && n.code !== 'ATEM' && String(n.code).trim())
    .map((n) => ({ t: slateSeconds(n.timestamp), code: String(n.code).trim() }))
    .filter((x) => x.t !== null)
    .map((x) => ({ frame: frameOfTcSec(day, wrap(x.t + offsetSec)), code: x.code }))
    .sort((a, b) => a.frame - b.frame);
}

/**
 * Slate-angle reads (cut_through_slate.js) + slate-note events → one event list. Where the slate
 * screen was readable, what it showed wins; where it wasn't (or there's no slate footage), the
 * notes fill in. A repeat of the code before it is dropped.
 */
function mergeReads(reads, events) {
  const R = (reads || []).filter((r) => r.to > r.from);
  const inRead = (f) => R.find((r) => f >= r.from && f < r.to);
  const all = [];
  for (const r of R) if (r.code) all.push({ frame: r.from, code: r.code, src: 'frame' });
  for (const e of events || []) {
    const r = inRead(e.frame);
    if (!r || !r.code) all.push({ ...e, src: 'slate' });
  }
  all.sort((a, b) => a.frame - b.frame);
  return all.filter((e, i) => i === 0 || e.code !== all[i - 1].code);
}

/** Every mic's own words, sorted by start (frames). */
function wordList(words) {
  return ((words && words.words) || []).filter((w) => w.own !== false && !w.ghost).sort((a, b) => a.s - b.s);
}

/** The middle of the longest pause in [lo, hi] (frames), or null when nobody talks there. */
function longestPause(W, lo, hi) {
  const inRange = W.filter((w) => w.e > lo && w.s < hi);
  if (!inRange.length) return null;
  let best = null;
  let prevEnd = lo;
  for (const w of inRange) {
    if (w.s > prevEnd && (!best || w.s - prevEnd > best.len)) best = { at: Math.round((prevEnd + w.s) / 2), len: w.s - prevEnd };
    prevEnd = Math.max(prevEnd, w.e);
  }
  if (hi > prevEnd && (!best || hi - prevEnd > best.len)) best = { at: Math.round((prevEnd + hi) / 2), len: hi - prevEnd };
  return best ? best.at : null;
}

/** Who talks in [a, b): mics with a real share of the words. */
function speakersIn(W, a, b) {
  const count = {};
  let n = 0;
  for (const w of W) {
    if (w.s >= a && w.s < b) { count[w.mic] = (count[w.mic] || 0) + 1; n += 1; }
  }
  const ranked = Object.entries(count).sort((x, y) => y[1] - x[1]);
  const speakers = ranked.filter(([, k]) => k >= SPEAKER_MIN_WORDS && k / Math.max(1, n) >= SPEAKER_SHARE).map(([m]) => m);
  return { words: n, speakers, top: ranked.length ? ranked[0][0] : null };
}

function safeId(s) {
  return String(s || '').replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
}

/** A Resolve timeline name: no characters the build's run line or file names choke on. */
function cleanName(s) {
  return String(s || '').replace(/[=:"\\/<>|?*\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
}

const tcLabel = (day, f) => frameToTc(f, day);

/**
 * The videos of the day.
 *   day       day_<LABEL>.json
 *   words     words_<LABEL>.json (optional: without it no pause snapping, no solo/convo guess)
 *   notes     LPOS slate notes [{ timestamp, code, note }] (optional: without them, one video per recording)
 *   offsetSec slate clock → multicam timecode (slateOffset's, or the page's override)
 *   label     the run label (names videos that have no J-code)
 *   firstCode the editor says the multicam starts on this code (notes already cut by notesFrom)
 */
function findVideos({ day, words = null, notes = [], offsetSec = 0, label = 'video', firstCode = '', reads = null, joins = [], marks = [], spans = [] }) {
  const fs_ = frameSec(day);
  const sec = (x) => Math.round(x / fs_);
  const W = wordList(words);
  const mics = (words && words.mics) || [...new Set(W.map((w) => w.mic))];
  const noteEvents = codeEvents(day, notes || [], offsetSec);
  const events = reads && reads.length ? mergeReads(reads, noteEvents) : noteEvents;
  const recs = recordingsOf(day);

  // 1. pieces: each recording, split where the code changes inside it
  const pieces = [];
  for (const [a, b] of recs) {
    const before = events.filter((e) => e.frame < a);
    const within = events.filter((e) => e.frame >= a && e.frame < b);
    let code = before.length ? before[before.length - 1].code : null;
    if (code === null && firstCode && !pieces.length && events.length) code = events[0].code;   // even if typed late
    let k = 0;
    // a code typed just after rolling names the recording
    while (k < within.length && within[k].frame < a + sec(START_GRACE_SEC)) { code = within[k].code; k += 1; }
    let start = a;
    for (; k < within.length; k += 1) {
      const e = within[k];
      if (e.code === code) continue;
      const lo = Math.max(start + sec(SHORT_SEC / 2), e.frame - sec(SPLIT_LOOKBACK_SEC));
      const hi = Math.min(b - 1, e.frame + sec(SPLIT_LOOKAHEAD_SEC));
      const at = hi > lo ? (longestPause(W, lo, hi) ?? Math.max(lo, e.frame - sec(2))) : null;
      if (at === null || at <= start || at >= b) { code = e.code; continue; }
      pieces.push({ from: start, to: at, code, recStart: start === a, recEnd: false });
      start = at;
      code = e.code;
    }
    pieces.push({ from: start, to: b, code, recStart: start === a, recEnd: true });
  }

  // 1b. the editor's marked ranges: cut the pieces at their edges, and say which piece is in which
  const S = (spans || []).filter((r) => r && r.to > r.from);
  const M = [...S.map((r) => [r.from, r.to]), ...(marks || [])].filter((r) => Array.isArray(r) && r[1] > r[0]);
  const edges = [...new Set(M.flat())].sort((x, y) => x - y);
  const cut = [];
  for (const p of pieces) {
    let start = p.from;
    for (const e of edges.filter((x) => x > p.from && x < p.to)) {
      cut.push({ ...p, from: start, to: e, recStart: p.recStart && start === p.from, recEnd: false });
      start = e;
    }
    cut.push({ ...p, from: start, to: p.to, recStart: p.recStart && start === p.from, recEnd: p.recEnd });
  }
  for (const p of cut) {
    const mid = (p.from + p.to) / 2;
    const m = M.findIndex((r) => mid >= r[0] && mid <= r[1]);
    p.markIdx = m >= 0 ? m : null;
  }

  // 2. the same code across a stop = one video with a restart (the gap between recordings is cut)
  const merged = [];
  for (const p of cut) {
    const last = merged[merged.length - 1];
    if (last && p.code && last.code === p.code && last.recEnd && p.recStart && last.markIdx === p.markIdx) {
      last.gaps.push([last.to, p.from]);
      last.to = p.to;
      last.restarts += 1;
      last.recEnd = p.recEnd;
    } else {
      merged.push({ ...p, gaps: [], restarts: 0 });
    }
  }

  // 2b. the editor's joins: every piece whose middle falls inside one joined range [from, to]
  // becomes one video (a stop between them is cut like a restart); survives Find again
  const joined = [];
  for (const p of merged) {
    const mid = (p.from + p.to) / 2;
    const ji = (joins || []).findIndex((r) => Array.isArray(r) && mid >= r[0] && mid <= r[1]);
    const j = p.markIdx !== null ? `m${p.markIdx}` : ji >= 0 ? `j${ji}` : null;
    const last = joined[joined.length - 1];
    if (j !== null && last && last.joinIdx === j) {
      if (p.from > last.to) last.gaps.push([last.to, p.from]);
      last.gaps.push(...p.gaps);
      last.to = p.to;
      last.restarts += p.restarts;
      last.recEnd = p.recEnd;
      last.code = last.code || p.code;
      last.joined = p.markIdx === null;
    } else {
      joined.push({ ...p, gaps: [...p.gaps], joinIdx: j, joined: false, marked: p.markIdx !== null });
    }
  }
  // marker spans: only the marked ranges are videos
  const kept = S.length ? joined.filter((v) => v.markIdx !== null) : joined;

  // 3. names, flags, who talks
  const seen = {};
  let noCode = 0;                                          // a recording the slate didn't name: no-code_1, no-code_2… (Jordan 2026-12-14)
  const videos = kept.map((v, i) => {
    const n = i + 1;
    const flags = [];
    const span = (v.to - v.from - v.gaps.reduce((t, [g0, g1]) => t + (g1 - g0), 0)) * fs_;
    if (!v.code && !v.marked) flags.push('No J-code');
    if (span < SHORT_SEC) flags.push('Short');
    if (v.restarts) flags.push(v.restarts > 1 ? `${v.restarts} restarts` : 'Restart');
    const who = speakersIn(W, v.from, v.to);
    if (W.length && who.words < FEW_WORDS) flags.push('Few words');
    if (reads && reads.length) {
      const seen_ = reads.filter((r) => r.to > v.from && r.from < v.to);
      if (seen_.length && !seen_.some((r) => r.code)) flags.push('Slate unreadable');
      else if (seen_.some((r) => r.code === v.code && !r.sure)) flags.push('Slate read unsure');
      // a code noted during this video that no video ended up with: the frames and the notes disagree
      const noted = [...new Set(noteEvents.filter((e) => e.frame >= v.from && e.frame < v.to).map((e) => e.code))]
        .filter((c) => c !== v.code && !joined.some((x) => x.code === c));
      if (noted.length && !v.joined) flags.push(`Notes say ${noted.join(', ')}`);
    }
    const later = kept.slice(i + 1).find((x) => x.code && x.code === v.code);
    if (later) flags.push(`${v.code} again at ${tcLabel(day, later.from)}`);
    const kind = mics.length > 1 && who.speakers.length >= 2 ? 'convo' : 'solo';
    const talker = kind === 'solo' ? (who.speakers[0] || who.top || mics[0] || null) : null;
    const span_ = v.markIdx !== null && v.markIdx < S.length ? S[v.markIdx] : null;
    const base = (span_ && cleanName(span_.name)) || cleanName(v.code) || `no-code_${++noCode}`;
    seen[base] = (seen[base] || 0) + 1;
    const name = seen[base] > 1 ? `${base} (${seen[base]})` : base;
    return {
      id: `v${String(n).padStart(2, '0')}${span_ && safeId(span_.name) ? `_${safeId(span_.name)}` : v.code ? `_${safeId(v.code)}` : ''}`,
      n, name, code: v.code || (span_ && span_.code) || null, from: v.from, to: v.to, gaps: v.gaps,
      fromTc: tcLabel(day, v.from), toTc: tcLabel(day, v.to), minutes: span / 60,
      words: who.words, kind, talker, delivery: kind === 'convo' ? 'convo' : null, flags, include: true,
      ...(v.joined ? { joined: true } : {}),
      ...(v.marked ? { marked: true } : {}),
      ...(span_ ? { fromMarker: true } : {})
    };
  });
  // a name used twice: the first gets "(1)" too, so neither is a plain J-code
  for (const v of videos) if (seen[v.name] > 1) v.name = `${v.name} (1)`;
  return videos;
}

/**
 * Create multicam: one timeline per recording, named "<J-code>_raw" from the code active at the
 * recording's midpoint (a best guess; codes are typed late, so not its start).
 */
function spanTimelines({ day, notes = [], offsetSec = 0, label = 'video' }) {
  const events = codeEvents(day, notes || [], offsetSec);
  const spans = recordingsOf(day).map(([a, b], i) => {
    const mid = (a + b) / 2;
    const active = events.filter((e) => e.frame <= mid).pop();
    return { n: i + 1, a, b, code: active ? cleanName(active.code) : '' };
  });
  const total = {};
  for (const s of spans) if (s.code) total[s.code] = (total[s.code] || 0) + 1;
  const seen = {};
  let noCode = 0;
  return spans.map((s) => {
    seen[s.code] = (seen[s.code] || 0) + 1;
    const name = !s.code ? `no-code_${++noCode}_raw`
      : total[s.code] > 1 ? `${s.code}_raw (${seen[s.code]})` : `${s.code}_raw`;
    return { name, code: s.code || null, segments: [[s.a, s.b]] };
  });
}

module.exports = { spanTimelines, findVideos, notesFrom, pickShootDay, shootDays, slateOffset, cleanName };
