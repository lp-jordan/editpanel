'use strict';
/**
 * Cut-through (beta): Claude as the editor, solo or conversation — the Z8 method, in the app.
 *
 *   words_<LABEL>.json (+ unheard stretches) → numbered transcript
 *   → Claude (cut_through/editor_briefs/solo.md) edits it like Z8: every removal AND every
 *     shot (which angle, where the cut lands), by token number, per the delivery type
 *     (scripted with retakes / free talk / live stage)
 *   → token anchors in frames (word edges around each removal and shot)
 *   → place_cuts.py removals=<file> levels=<file> places every cut from the waveform
 *     (Z8: 3 fr clear of sound), trims pauses, keeps the hard rules (angle change at
 *     every removal, no blink shots) and builds the audio.
 *
 * Client words go to Claude and to the run folder only, never into git. The
 * briefs live in cut_through/editor_briefs/ (solo.md, conversation.md).
 */
const fs = require('fs');
const path = require('path');
const AnthropicModule = require('@anthropic-ai/sdk');
const { energyModel, energyLabel } = require('./cut_through_energy');
const { angleNo, REFUSAL_FALLBACK, withRefusalFallback } = require('./cut_through_util');
const narrationLib = require('./cut_through_narration');

const Anthropic = AnthropicModule.default || AnthropicModule;

const DEFAULT_MODEL = 'claude-opus-5-5';
// $ per million tokens (Claude Opus 5.5; cache write = 1.25× input)
const PRICES = {
  'claude-opus-5-5': { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
  // Score's read-through (prompts under 100K tokens)
  'claude-haiku-5-5': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125 }
};
const KINDS = ['retake', 'false_start', 'self_correction', 'flub', 'chatter', 'pre_roll', 'post_roll', 'filler', 'interruption', 'other'];
const DELIVERY = {
  scripted: 'Scripted, with retakes — the talent reads or recites prepared lines and redoes them until they are right.',
  free: 'Free talk — one person speaking unscripted to camera; no planned retakes.',
  stage: 'Live on stage with an audience — a real event, one continuous performance, no retakes.',
  convo: 'A recorded conversation (interview / podcast) — unscripted, seated, made for an episode; no planned retakes.',
  narration: 'Audiobook narration — audio only, no picture. The narrator reads a manuscript aloud and re-reads any line they flub until it is right.'
};
// stage talks mostly lose dead air: pauses longer than 1.5 s go down to ~0.75 s (else > 30 fr → 11 fr)
// conversations: pauses are mostly turn-taking — only over 2 s, down to ~0.75 s
// min_save: a pause trim costs an angle change, so on stage / in conversation only trim when it saves
// that much (or a shot change already sits in the pause) — Bill Smith 2026-11-05: 0.5 s trims forced 8 extra cuts
// scripted: gaps over ~0.8 s go down to ~0.5 s (Elevate, Jordan 2026-11-06: 19–26 fr gaps after a line read long)
// scripted joins and ends, from Compare on Jordan's edits (Chad Volkert 2026-11-09): ~10 fr after the outgoing word,
// ~2 before the incoming one (raised to 3, Jordan 2026-11-10); ~6 fr before the first word, 24 after the last
// narration (audiobook, 2026-11-12 first cut — tune on the first real book): gaps over ~1.25 s (between takes, page
// turns) go down to ~0.75 s; ~10 fr of air after the outgoing word, 4 before the incoming one; 12 fr before the first word
const PAUSES = { narration: { max: 30, left: 18, min_save: 0, before: 4, join_after: 10, head: 12, tail: 36 }, scripted: { max: 20, left: 12, min_save: 0, before: 3, join_after: 10, head: 9, tail: 24 }, stage: { max: 36, left: 18, min_save: 36 }, convo: { max: 48, left: 18, min_save: 24 } };
const LINE_GAP_SEC = 0.6;
const MAX_WORDS = 15000;           // ≈ 2.4 h of talk ≈ $1.75 on Opus: the most one Claude pass may take
const SHOW_PAUSE_SEC = 1.5;
// narration is planned in parts (2026-11-20): one pass over a 2-hour read (Ben webinar, 11-12)
// found 74 removals in 118 min; course videos reach Claude as 5–15 min J-code videos. Parts are
// for planning only: their answers merge back into one edit per chapter (seconds below).
const PART = { target: 12 * 60, min: 8 * 60, max: 15 * 60 };
// a talk / conversation goes in one pass, unless it is over MAX_WORDS (a podcast with no slate codes is
// one 94-min video: Frenzy 2026-12-15, 15,039 words) — then in parts of about this long
const LONG_PART = { target: 35 * 60, min: 20 * 60, max: 45 * 60 };
const PART_CONTEXT_WORDS = 60;     // read-only words shown either side of a part
const PART_PARALLEL = 3;           // live: parts asked at once
const ENERGY_EVERY_SEC = 10;      // energy hints: one reading per talker per ~10 s at most

// What Jordan's own edits do with each kind of angle (docs/ai-rough-cut-style-guide.md, measured).
const ANGLE_HABITS = {
  wide: 'the wide — backbone with the close-up; holds ~9.5 s (4.5–18 s); opens and closes; the most common landing after a removal',
  closeup: 'the close-up (punch-in) — backbone with the wide; holds ~8.7 s (5–13.5 s)',
  slider: 'the slider (moving shot) — an insert: ~6 s (4–8 s), usually entered from the close-up, back to the close-up (or the wide)',
  side: 'the side angle — an insert: ~5 s (3–6 s), entered from the wide and back to the wide',
  insert: 'an insert angle — short accents of ~5 s',
  other: 'another angle — use only where it clearly helps'
};

// a conversation's slider (Jordan 2026-11-20): on one person, it's their alternate angle (measured on
// Jordan's CedricConvo edit, docs/ai-rough-cut-style-guide.md: ~1 shot in 8, median 5.5 s, guest CU →
// slider → guest CU, 94% of its shots while that person talks); on everyone, a second wide
const CONVO_SLIDER = {
  person: (p) => `the slider on the person on the ${p} mic (moving shot) — their alternate angle: ~5.5 s (4–8 s), only while they talk, entered from their close-up and back to it; Jordan uses it for about 1 shot in 8 (roughly once a minute while they talk)`,
  everyone: 'the slider on everyone (a moving two-shot) — a second wide, used inside the conversation: ~4–6 s on a strong line, when both talk, as cover at a removal, or a reset after a long run of close-ups; never the opening or closing shot',
  unknown: 'the slider (moving shot) — an alternate angle: ~5.5 s (4–8 s), about 1 shot in 8; who it shows isn\'t set, so use it on the person it frames (enter from their close-up, back to it)'
};

// the slider's moving stretches are read from its video (on trial 2026-11-10); the placer enforces them
const SLIDER_MOVING = '; only usable while it is moving — the program keeps your slider shots to its moving stretches (a few seconds each) and gives the rest to the close-up, so keep slider shots short';

function buildSchema(angles) {
  const schema = {
  type: 'object',
  additionalProperties: false,
  required: ['removals', 'shots', 'beats', 'notes'],
  properties: {
    shots: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'angle', 'why'],
        properties: {
          from: { type: 'integer' },
          angle: { type: 'string', enum: angles },
          why: { type: 'string' }
        }
      }
    },
    removals: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['from', 'to', 'kind', 'reason'],
        properties: {
          from: { type: 'integer' },
          to: { type: 'integer' },
          kind: { type: 'string', enum: KINDS },
          reason: { type: 'string' }
        }
      }
    },
    // the last word of a finished thought / topic: the cut or pause after it keeps a beat (Jordan, 2026-11-06)
    beats: { type: 'array', items: { type: 'integer' } },
    // "check here" spots: each becomes a red marker on the finished timeline
    notes: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['at', 'note'],
        properties: { at: { type: 'integer' }, note: { type: 'string' } }
      }
    }
  }
  };
  if (!angles || !angles.length) {                 // narration: sound only, no shots to choose
    delete schema.properties.shots;
    schema.required = schema.required.filter((k) => k !== 'shots');
  }
  return schema;
}

/**
 * Words + unheard stretches in [start, end), in time order. One mic = one talker (solo); several
 * mics = a conversation: each word is said by the owner of the mic it's loudest on (`own`), and
 * every token carries who (`who` = that mic's angle).
 */
function buildTokens(wordsFile, { start = 0, end = Infinity, talker: only = null } = {}) {
  const all = wordsFile.mics || [];
  // one person's video on a conversation day: only their mic
  const people = only && all.includes(only) ? [only] : all;
  const talker = people[0] || null;
  const multi = people.length > 1;
  const mine = (x) => talker === null || (multi ? people.includes(x.mic) : x.mic === talker);
  const toks = [];
  for (const w of wordsFile.words || []) {
    // ghost: a word Whisper wrote twice that was said once (WhisperX alignment can't find it)
    if (w.own !== false && !w.ghost && mine(w) && w.s >= start && w.s < end) toks.push({ kind: 'w', s: w.s, e: w.e, text: String(w.w).trim(), who: w.mic });
  }
  for (const u of wordsFile.unheard || []) {
    if (mine(u) && u.s >= start && u.s < end) toks.push({ kind: 'u', s: u.s, e: u.e, text: '', who: u.mic });
  }
  toks.sort((a, b) => a.s - b.s);
  return { talker, people, multi, tokens: toks };
}

function clock(sec) {
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Numbered transcript: `[12:41] 412 the 413 best … ⟨pause 2.4 s⟩`. With `speakers` (a map of
 * mic angle → label) every line says who's talking and a new line starts when the talker changes:
 * `[12:41] Camera 2: 412 the …`.
 */
function renderTranscript(tokens, frameSec, speakers = null, energy = null, range = null) {
  const lines = [];
  let cur = null;
  let prevEnd = null;
  let prevWho = null;
  // energy hints (on trial, 2026-11-10): read at most every ENERGY_EVERY_SEC, shown only on a change
  const said = {};
  const readAt = {};
  // range [i0, i1]: just that part, numbered with the whole recording's token numbers
  const off = range ? range[0] : 0;
  (range ? tokens.slice(range[0], range[1] + 1) : tokens).forEach((t, k) => {
    const i = k + off;
    const gap = prevEnd === null ? 0 : (t.s - prevEnd) * frameSec;
    if (!cur || gap > LINE_GAP_SEC || (speakers && t.who !== prevWho)) {
      if (cur) lines.push(cur);
      cur = `[${clock(t.s * frameSec)}]${speakers ? ` ${speakers[t.who] || t.who}:` : ''}`;
      if (energy && t.kind === 'w' && !(t.s - (readAt[t.who] ?? -Infinity) < ENERGY_EVERY_SEC / frameSec)) {
        readAt[t.who] = t.s;
        const label = energyLabel(energy.at(t.s, t.who));
        if (label && label !== said[t.who]) {
          said[t.who] = label;
          cur = `⟨energy${speakers ? ` ${speakers[t.who] || t.who}` : ''}: ${label}⟩\n${cur}`;
        }
      }
      if (gap > SHOW_PAUSE_SEC) cur = `⟨pause ${gap.toFixed(1)} s⟩\n${cur}`;
      prevWho = t.who;
    }
    cur += t.kind === 'u' ? ` ${i} ⟨unheard sound ${((t.e - t.s) * frameSec).toFixed(1)} s⟩` : ` ${i} ${t.text}`;
    prevEnd = Math.max(prevEnd === null ? t.e : prevEnd, t.e);
  });
  if (cur) lines.push(cur);
  return lines.join('\n');
}

const CUE_WORDS = new Set(['slide', 'chapter', 'part', 'section']);
const bare = (t) => String((t && t.text) || '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Planning parts for a long read: token ranges [i0, i1] of about PART.target seconds, never over
 * PART.max (a last stretch under PART.max + PART.min is halved, so no tiny part). Each split sits
 * before a token where the read naturally breaks: a long pause scores its length (up to 10 s), a
 * spoken cue starting after a pause ("Slide 12…", "End of slide", "Chapter…") 4 more, and every 2 min away from
 * the aim costs 1. A short read is one part.
 */
function partRanges(tokens, frameSec, part = PART) {
  if (!tokens.length) return [];
  const last = tokens.length - 1;
  const out = [];
  let i0 = 0;
  while (i0 <= last) {
    const t0 = tokens[i0].s;
    const left = (tokens[last].e - t0) * frameSec;
    if (left <= part.max) { out.push([i0, last]); break; }
    const aim = left < part.max + part.min ? left / 2 : part.target;
    const lo = Math.max(aim * 0.5, aim - 4 * 60);
    const hi = Math.min(part.max, aim + 3 * 60);
    let best = -1;
    let bestScore = -Infinity;
    let prevEnd = tokens[i0].e;
    for (let i = i0 + 1; i <= last; i += 1) {
      const at = (tokens[i].s - t0) * frameSec;
      if (at > hi) break;
      const gap = Math.max(0, (tokens[i].s - prevEnd) * frameSec);
      prevEnd = Math.max(prevEnd, tokens[i].e);
      if (at < lo) continue;
      // a cue starts here ("Slide 12…", "Chapter…", "End of slide…") after a real pause — not
      // "the slide shows" mid-sentence
      const cue = gap >= 0.4 && (CUE_WORDS.has(bare(tokens[i])) || (bare(tokens[i]) === 'end' && bare(tokens[i + 1]) === 'of'));
      const score = Math.min(gap, 10) + (cue ? 4 : 0) - Math.abs(at - aim) / 120;
      if (score > bestScore) { bestScore = score; best = i; }
    }
    if (best <= i0) {                                 // no token in the window: cut at the first past it
      best = i0 + 1;
      while (best < last && (tokens[best].s - t0) * frameSec < aim) best += 1;
    }
    // "Slide | number 20": a cue word left at the end of the part goes with what it announces
    if (best - 1 > i0 && CUE_WORDS.has(bare(tokens[best - 1]))) best -= 1;
    out.push([i0, best - 1]);
    i0 = best;
  }
  return out;
}

/** Plain words of tokens (no numbers): the read-only context beside a part. With `speakers`, a label
 *  wherever the talker changes. */
function plainText(tokens, frameSec, speakers = null) {
  if (!tokens.length) return '';
  let who = null;
  return `[${clock(tokens[0].s * frameSec)}] ${tokens.map((t) => {
    const label = speakers && t.who !== who ? `${speakers[t.who] || t.who}: ` : '';
    who = t.who;
    return label + (t.kind === 'u' ? '⟨sound⟩' : t.text);
  }).join(' ')}`;
}

/** The stretch of the manuscript a part covers: from a little before where its first words are
 *  found to a little after where the next part's are; the whole text when they can't be found. */
function manuscriptSlice(script, tokens, range, nextRange, margin = 60) {
  const raw = [...String(script || '').matchAll(/\S+/g)];
  if (!raw.length) return '';
  const seq = [];
  const rawOf = [];
  raw.forEach((m, r) => narrationLib.normWords(m[0]).forEach((n) => { seq.push(n); rawOf.push(r); }));
  const target = (i0) => narrationLib.normWords(tokens.slice(i0, i0 + 30).filter((t) => t.kind === 'w').map((t) => t.text).join(' ')).slice(0, 12);
  const a = range[0] === 0 ? 0 : narrationLib.locate(seq, target(range[0]), 0);
  const b = nextRange ? narrationLib.locate(seq, target(nextRange[0]), Math.max(0, a)) : seq.length;
  const r0 = a > 0 ? Math.max(0, rawOf[a] - margin) : 0;
  const r1 = b >= 0 && b < seq.length ? Math.min(raw.length, rawOf[b] + margin) : raw.length;
  if (r1 <= r0) return String(script);
  const end = r1 < raw.length ? raw[r1].index : script.length;
  return String(script).slice(raw[r0].index, end).trim();
}

/**
 * Parts' answers (readMessage results, in ctx.parts order) → one answer for finishPlan: removals,
 * beats, notes and shots joined; anything numbered outside its own part is dropped (a part only
 * sees its own numbers); usage summed. Returns { parsed, usage, model, problems }.
 */
function mergeParts(ctx, answers) {
  const parsed = { removals: [], beats: [], notes: [], shots: [] };
  const problems = [];
  const usage = {};
  ctx.parts.forEach((p, k) => {
    const a = answers[k];
    const inside = (i) => Number.isInteger(i) && i >= p.range[0] && i <= p.range[1];
    for (const r of (a.parsed && a.parsed.removals) || []) {
      if (inside(Number(r.from)) && inside(Number(r.to))) parsed.removals.push(r);
      else problems.push(`part ${k + 1}: skipped ${JSON.stringify({ from: r.from, to: r.to })}: outside the part`);
    }
    parsed.beats.push(...((a.parsed && a.parsed.beats) || []).filter(inside));
    parsed.notes.push(...((a.parsed && a.parsed.notes) || []).filter((n) => typeof n === 'string' || n.at == null || inside(n.at)));
    parsed.shots.push(...((a.parsed && a.parsed.shots) || []).filter((x) => inside(x.from)));
    for (const [key, v] of Object.entries(a.usage || {})) if (typeof v === 'number') usage[key] = (usage[key] || 0) + v;
  });
  return { parsed, usage, model: (answers[0] && answers[0].model) || ctx.model, problems };
}

/** Check Claude's ranges; returns {ok:[...], problems:[...]} (sorted, de-overlapped). */
function validateRemovals(removals, nTokens) {
  const ok = [];
  const problems = [];
  for (const r of Array.isArray(removals) ? removals : []) {
    const from = Number(r.from);
    const to = Number(r.to);
    if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to >= nTokens || to < from) {
      problems.push(`skipped ${JSON.stringify({ from: r.from, to: r.to })}: not a token range`);
      continue;
    }
    ok.push({ from, to, kind: KINDS.includes(r.kind) ? r.kind : 'other', reason: String(r.reason || '') });
  }
  ok.sort((a, b) => a.from - b.from);
  const merged = [];
  for (const r of ok) {
    const last = merged[merged.length - 1];
    if (last && r.from <= last.to + 1) {
      if (r.from <= last.to) problems.push(`merged overlapping ${last.from}–${last.to} and ${r.from}–${r.to}`);
      last.to = Math.max(last.to, r.to);
      if (!last.kind.split('+').includes(r.kind)) last.kind += `+${r.kind}`;
      last.reason = [last.reason, r.reason].filter(Boolean).join(' / ');
    } else {
      merged.push({ ...r });
    }
  }
  return { ok: merged, problems };
}

/**
 * The retake plays whole (Jordan, ELEVATE_MC_6 Compare 2026-12-08): a retake / flub removal whose last
 * words are the same words kept right before it ("…The first [one is… No,] The first one is…")
 * keeps take 1's opening glued to take 2. Slide the removal back over those words: the kept text is
 * the same, but the later take now plays unbroken. Only when the removal is longer than the match
 * (a pure doubled word may be a transcription double) and the words before are kept, heard words.
 * Returns {ok (re-merged), slid: [{from, to, k, words}]}.
 */
const SPLICE_KINDS = /retake|flub|false_start|self_correction/;
const SPLICE_MAX = 8;
function slideSplices(tokens, removals) {
  const norm = (t) => (t && t.kind !== 'u' ? String(t.text || '').toLowerCase().replace(/[^a-z0-9']/g, '') : null);
  const out = removals.map((r) => ({ ...r }));
  const slid = [];
  out.forEach((r, i) => {
    if (!SPLICE_KINDS.test(r.kind)) return;
    const floor = i > 0 ? out[i - 1].to + 1 : 0;
    for (let k = Math.min(SPLICE_MAX, r.to - r.from, r.from - floor); k >= 1; k--) {
      let same = true;
      for (let j = 0; j < k && same; j++) {
        const a = norm(tokens[r.from - k + j]);
        same = !!a && a === norm(tokens[r.to - k + 1 + j]);
      }
      if (!same) continue;
      slid.push({ from: r.from, to: r.to, k, words: tokens.slice(r.from - k, r.from).map((t) => t.text).join(' ') });
      r.from -= k;
      r.to -= k;
      break;
    }
  });
  return { ok: validateRemovals(out, tokens.length).ok, slid };
}

/**
 * Claude's shots → in order, valid angles, each starting on a kept token (a shot that starts
 * inside a removal moves to the first token after it). Returns {ok, problems}.
 */
function validateShots(shots, removals, nTokens, angles) {
  const problems = [];
  const isCut = (i) => removals.some((r) => r.from <= i && i <= r.to);
  const out = [];
  for (const x of Array.isArray(shots) ? shots : []) {
    let from = Number(x.from);
    if (!Number.isInteger(from) || from < 0 || from >= nTokens || !angles.includes(x.angle)) {
      problems.push(`skipped shot ${JSON.stringify({ from: x.from, angle: x.angle })}`);
      continue;
    }
    while (from < nTokens && isCut(from)) from += 1;
    if (from >= nTokens) continue;
    out.push({ from, angle: x.angle, why: String(x.why || '') });
  }
  out.sort((a, b) => a.from - b.from);
  const dedup = [];
  out.forEach((x) => {
    if (dedup.length && dedup[dedup.length - 1].from === x.from) dedup[dedup.length - 1] = x;
    else dedup.push(x);
  });
  return { ok: dedup, problems };
}

/** Shots → frames, with the word anchors place_cuts.py snaps from (the quiet before the word). */
function toFrameShots(tokens, shots, removals) {
  const isCut = (i) => removals.some((r) => r.from <= i && i <= r.to);
  return shots.map((x) => {
    const t = tokens[x.from];
    const p = x.from - 1;
    // the kept word right before (none when a removal sits between: that join is cut anyway)
    const prevEnd = p >= 0 && !isCut(p) ? tokens[p].e : null;
    return { at: Math.floor(t.s), start: t.s, prev_end: prevEnd, angle: x.angle };
  });
}

/**
 * Token ranges → frame spans, keeping ~6 fr of air after the kept token before
 * and ~5 fr before the kept token after (≈11 fr across the join), tighter when
 * the tokens themselves sit closer. Same rule as place_cuts.py's cut_span.
 */
function toFrameSpans(tokens, removals, { start, end }) {
  return removals.map((r) => {
    const prev = tokens[r.from - 1];
    const next = tokens[r.to + 1];
    const first = tokens[r.from];
    let a = prev ? Math.floor(prev.e + Math.min(6, Math.max(0, first.s - prev.e))) : start;
    let b = next ? Math.min(Math.ceil(next.s - Math.min(5, Math.max(0, next.s - tokens[r.to].e))), Math.floor(next.s)) : end;
    a = Math.max(start, a);
    b = Math.min(end, b);
    // anchors for place_cuts.py's waveform placement (Z8): the kept word before, the cut's first
    // and last token, the kept word after
    const said = tokens.slice(r.from, Math.min(r.to + 1, r.from + 10)).map((t) => (t.kind === 'u' ? '⟨sound⟩' : t.text)).join(' ');
    return { from: a, to: Math.max(a, b), why: r.kind, reason: r.reason || '', words: said + (r.to - r.from >= 10 ? ' …' : ''),
      prev_end: prev ? prev.e : null, cut_start: first.s, cut_end: tokens[r.to].e, next_start: next ? next.s : null };
  }).filter((x) => x.to > x.from);
}

/** factor 0.5 = the Message Batches price (half of every token). */
function costOf(model, usage, factor = 1) {
  const p = PRICES[model] || PRICES[DEFAULT_MODEL];
  const u = usage || {};
  const dollars = ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output +
    (u.cache_read_input_tokens || 0) * p.cacheRead + (u.cache_creation_input_tokens || 0) * p.cacheWrite) / 1e6;
  return Math.round(dollars * factor * 1000) / 1000;
}

/** The request for one edit (live: streamed; batch: one entry's params, as-is). */
function requestParams({ model = DEFAULT_MODEL, effort = 'high', system, transcript, meta, angles }) {
  return {
    model,
    // a shot list for a long talk is a few hundred entries on top of the removals and thinking
    max_tokens: 128000,
    thinking: { type: 'adaptive' },
    output_config: { effort, format: { type: 'json_schema', schema: buildSchema(angles) } },
    // the brief is the same for every video in a run: cached, so only the first call pays for it in full
    system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content: `${meta}\n\n<transcript>\n${transcript}\n</transcript>\n\nReturn the edit: removals, ${angles && angles.length ? 'shots, ' : ''}notes.` }]
  };
}

/** A finished message → { parsed, usage, model, stopReason }; a refusal / cut-off / bad JSON throws,
 *  carrying the usage (it's billed anyway). Live and batch answers both come through here. */
function readMessage(msg, model) {
  const paid = (e) => Object.assign(e, { usage: msg.usage, model: msg.model || model });
  if (msg.stop_reason === 'refusal') {
    const d = msg.stop_details || {};
    throw paid(new Error(`Claude declined (${d.category || 'refusal'}): ${d.explanation || ''}`.trim()));
  }
  if (msg.stop_reason === 'max_tokens') throw paid(new Error('Claude ran out of output room (max_tokens) — try a shorter Start/End range'));
  const text = (msg.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_) {
    throw paid(new Error(`Claude's answer wasn't valid JSON (stop: ${msg.stop_reason})`));
  }
  return { parsed, usage: msg.usage, model: msg.model || model, stopReason: msg.stop_reason };
}

/**
 * Ask Claude for the edit (removals + shots). Streams (long input, adaptive thinking) and
 * returns the final message parsed against buildSchema(angles).
 */
async function askClaude({ apiKey, model = DEFAULT_MODEL, effort = 'high', system, transcript, meta, angles = ['Camera 1', 'Camera 2'], client = null, onEvent = () => {},
  signal = null }) {
  const anthropic = client || makeClient(apiKey);
  const params = requestParams({ model, effort, system, transcript, meta, angles });
  const opts = signal ? { signal } : undefined;      // Cancel aborts the call in flight
  const run = async (withFallback) => {
    const stream = withFallback
      // Refusal fallback: if a safety classifier declines, the API re-runs on a
      // fallback model inside the same call (no model list to maintain).
      ? anthropic.beta.messages.stream({ ...params, ...REFUSAL_FALLBACK }, opts)
      : anthropic.messages.stream(params, opts);
    let chars = 0;
    let usage = null;                                // what's been billed so far, for a canceled call
    stream.on('text', (delta) => { chars += delta.length; onEvent({ type: 'writing', chars }); });
    if (typeof stream.on === 'function') {
      stream.on('streamEvent', (ev) => {
        if (ev && ev.type === 'message_start' && ev.message) usage = { ...(ev.message.usage || {}) };
        else if (ev && ev.type === 'message_delta' && ev.usage && usage) usage = { ...usage, ...ev.usage };
      });
    }
    try {
      return await stream.finalMessage();
    } catch (err) {
      if (signal && signal.aborted) {
        throw Object.assign(new Error('Canceled'), { canceled: true, ...(usage ? { usage, model } : {}) });
      }
      throw err;
    }
  };
  // the fallback option is a beta: if this account/API rejects it, ask once without it
  const msg = await withRefusalFallback(run);
  // a failed answer is still billed: readMessage's error carries its usage so the cost gets logged
  return readMessage(msg, model);
}

function makeClient(apiKey) {
  // maxRetries 0: an automatic retry re-runs (and re-bills) a whole long edit
  return new Anthropic({ ...(apiKey ? { apiKey } : {}), maxRetries: 0 });
}

/**
 * Everything one edit needs, without asking yet: the numbered transcript, Claude's brief and the
 * request (`params`). Deterministic from the files, so a batch answer is read back by preparing the
 * same video again. Throws on an empty or too-long range.
 */
function preparePlan({ label, wordsPath, dayPath, promptPath, start, end, model, effort, delivery = 'scripted', roles = {}, direction = '',
  talker: only = null, energy: useEnergy = true, sliderMoving = false, noCut = [], manuscript = '' }) {
  const words = JSON.parse(fs.readFileSync(wordsPath, 'utf8'));
  const day = JSON.parse(fs.readFileSync(dayPath, 'utf8'));
  const frameSec = day.frame_sec[0] / day.frame_sec[1];
  const { talker, people, multi, tokens } = buildTokens(words, { start, end, talker: only });
  if (!tokens.length) throw new Error('No words in that range');
  const s0 = Math.max(start, Math.floor(tokens[0].s) - 18);
  const e0 = Math.min(end, Math.ceil(tokens[tokens.length - 1].e) + 24);
  // a conversation: angle N is the person on camera N (Jordan's rule), so a mic's angle names its talker
  const speakers = multi ? Object.fromEntries(people.map((p, k) => [p, `${p}`])) : null;
  const energy = useEnergy ? energyModel(words.words, frameSec) : null;
  const transcript = renderTranscript(tokens, frameSec, speakers, energy);
  const system = fs.readFileSync(promptPath, 'utf8');
  const nWords = tokens.filter((t) => t.kind === 'w').length;
  const nUnheard = tokens.length - nWords;
  // angles Jordan marked "don't use" (and a Slate) are never offered
  const skip = new Set([...(roles.skip || []), ...(day.angles || []).filter((a) => /slate/i.test(a) && !people.includes(a))]);
  const angles = [...(day.angles || [])].filter((a) => !skip.has(a)).sort((x, y) => angleNo(x) - angleNo(y));
  const wide = roles.wide && angles.includes(roles.wide) ? roles.wide : (angles.includes('Camera 1') ? 'Camera 1' : angles[0]);
  const punch = roles.punch || angles.find((a) => a !== wide) || wide;
  const slider = roles.slider || [];
  const side = roles.side || [];
  const insert = (a) => (slider.includes(a) ? ANGLE_HABITS.slider + (sliderMoving ? SLIDER_MOVING : '') : side.includes(a) ? ANGLE_HABITS.side
    : (roles.extra || []).includes(a) ? ANGLE_HABITS.insert : ANGLE_HABITS.other);
  const shows = roles.sliderShows || {};
  const convoSlider = (a) => (shows[a] === 'everyone' ? CONVO_SLIDER.everyone : people.includes(shows[a]) ? CONVO_SLIDER.person(shows[a]) : CONVO_SLIDER.unknown)
    + (sliderMoving ? SLIDER_MOVING.replace('to the close-up', "to the talker's close-up") : '');
  const roster = multi
    ? angles.map((a) => `${a} = ${a === wide ? (slider.includes(a) || shows[a] === 'everyone' ? 'the wide (everyone in shot; a moving slider — use it as the wide)' : 'the wide (everyone in shot)')
        + (people.includes(a) ? ` — also the shot for the person speaking on the ${a} mic, who has no close-up` : '')
      : people.includes(a) ? `close-up of the person speaking on the ${a} mic` : slider.includes(a) ? convoSlider(a) : insert(a)}`)
    : angles.map((a) => `${a} = ${a === wide ? ANGLE_HABITS.wide : a === punch ? ANGLE_HABITS.closeup : insert(a)}`);
  const insertNote = !multi && angles.some((a) => slider.includes(a) || side.includes(a))
    ? 'Inserts are part of Jordan\'s rhythm, not an exception: about a quarter of his cuts after a removal land on one, and he uses the slider about 1.5× as often as the side. Put them on strong lines, lists, examples and story beats.'
    : null;
  const narration = day.source === 'audio_timeline';
  const script = String(manuscript || '').trim();
  // what a part is told about its place in the whole, with the read-only words either side
  const partNote = (part) => (part ? ['', `This is part ${part.n} of ${part.of} of one longer recording; each part is edited on its own and the parts are joined in order. ` +
      'The lines under "Just before this part" and "Just after this part" are context only (no token numbers): they are edited in the neighbouring part. ' +
      'Use them at your part\'s edges: a line at the end of your part that is read again just after it is an earlier take (remove it here); ' +
      'a line at the start of your part that re-reads one just before it is the take to keep. Never refer to them in removals, beats or notes.',
    ...(part.before ? ['', `Just before this part:\n${part.before}`] : []),
    ...(part.after ? ['', `Just after this part:\n${part.after}`] : [])] : []);
  const narrationMeta = ({ minutes, words: nw, unheard: nu, text, part = null }) => [
    `Recording: ${label}, ${minutes.toFixed(1)} min of audiobook narration, one narrator, ` +
      `${nw} words, ${nu} unheard-sound marks. Audio only: there are no camera angles and no shots.`,
    ...partNote(part),
    `Delivery: ${DELIVERY.narration}`,
    ...(text ? ['', 'The manuscript for this part of the recording (what the narrator should read; the transcript is what they actually said):',
      `<manuscript>\n${text}\n</manuscript>`] : ['', 'No manuscript was given: judge the takes from the transcript alone.']),
    ...(String(direction || '').trim() ? ['', `Direction from Jordan for this recording (follow it; where it disagrees with the guidelines in your brief, it wins):`,
      String(direction).trim()] : [])
  ].join('\n');
  const cameraMeta = ({ minutes, words: nw, unheard: nu, part = null }) => [
    `Recording: ${label}, ${minutes.toFixed(1)} min, ` +
      (multi ? `${people.length} people, each on their own mic (${people.join(', ')}); a line's label says who is talking, ` :
        `one speaker (audio: ${talker || 'mic'}), `) +
      `${nw} words, ${nu} unheard-sound marks${words.unheard ? '' : ' (this transcript predates unheard-sound detection)'}.`,
    ...partNote(part),
    ...(part ? [`The edit plays straight through from part to part: ${[
      part.n > 1 ? 'your part starts mid-recording, so it has no opening shot and no pre-roll (start on whoever is talking)' : '',
      part.n < part.of ? 'your part stops mid-recording, so it has no closing shot and no post-roll' : ''].filter(Boolean).join('; ')}.`, ''] : []),
    `Delivery: ${DELIVERY[delivery] || DELIVERY.scripted}`,
    `Angles:\n${roster.map((x) => `- ${x}`).join('\n')}`,
    ...(insertNote ? [insertNote] : []),
    // Jordan's per-multicam "never cut from X to Y" (2026-11-10): hard rules, the program enforces them
    ...((noCut || []).filter((r) => r.split('>').every((a) => angles.includes(a))).length
      ? [`Never cut directly between these angles (the program enforces it; go through another angle): ${noCut.filter((r) => r.split('>').every((a) => angles.includes(a))).map((r) => r.replace('>', ' → ')).join(', ')}.`]
      : []),
    // Jordan's own words for this recording — they steer the guidelines, not the hard rules
    ...(String(direction || '').trim() ? ['', `Direction from Jordan for this recording (follow it; where it disagrees with the guidelines in your brief, it wins):`,
      String(direction).trim()] : [])
  ].join('\n');
  const partMeta = narration ? narrationMeta : cameraMeta;
  const meta = partMeta({ minutes: (e0 - s0) * frameSec / 60, words: nWords, unheard: nUnheard, text: script });
  // one pass over a whole day can run out of output room and is billed anyway (2026-11-06): a camera
  // video over MAX_WORDS goes in parts too
  const ranges = narration ? partRanges(tokens, frameSec)
    : nWords > MAX_WORDS ? partRanges(tokens, frameSec, LONG_PART) : [[0, tokens.length - 1]];
  const parts = ranges.length < 2
    ? [{ range: ranges[0], transcript, meta, nWords, minutes: (e0 - s0) * frameSec / 60 }]
    : ranges.map((range, k) => {
      const [i0, i1] = range;
      const own = tokens.slice(i0, i1 + 1);
      const words = own.filter((t) => t.kind === 'w').length;
      const before = plainText(tokens.slice(0, i0).filter((t) => t.kind === 'w').slice(-PART_CONTEXT_WORDS), frameSec, speakers);
      const after = plainText(tokens.slice(i1 + 1).filter((t) => t.kind === 'w').slice(0, PART_CONTEXT_WORDS), frameSec, speakers);
      const text = script ? manuscriptSlice(script, tokens, range, ranges[k + 1]) : '';
      return { range, nWords: words, minutes: (own[own.length - 1].e - own[0].s) * frameSec / 60,
        transcript: renderTranscript(tokens, frameSec, speakers, energy, range),
        meta: partMeta({ minutes: (own[own.length - 1].e - own[0].s) * frameSec / 60, words, unheard: own.length - words, text,
          part: { n: k + 1, of: ranges.length, before, after } }) };
    });
  // parts stay far under this; only a broken transcript (hours of words in minutes) gets here
  const longest = Math.max(...parts.map((p) => p.nWords));
  if (longest > MAX_WORDS) {
    throw new Error(`Too long for one Claude pass: ${longest} words in one part. Pick a shorter From/To.`);
  }
  parts.forEach((p) => { p.params = requestParams({ model: model || DEFAULT_MODEL, effort, system, transcript: p.transcript, meta: p.meta, angles }); });
  const params = parts[0].params;
  return { label, tokens, s0, e0, frameSec, angles, system, transcript, meta, nWords, minutes: (e0 - s0) * frameSec / 60,
    model: model || DEFAULT_MODEL, effort, delivery, direction, energy: !!energy, params, parts };
}

const COST_HEADER = 'when,label,step,model,effort,input_tokens,output_tokens,cache_read,cache_write,usd,seconds,minutes,kind';

/** Appends one Claude call to <costs folder>/cut_through_costs.csv. minutes + kind (1.2.144) feed the
 *  cost estimate (cut_through_estimate.js); a file from before gets the two columns added to its header. */
function logCost({ costsDir, outDir, label, step, model, effort, usage, seconds = 0, factor = 1, minutes = null, kind = '' }) {
  fs.mkdirSync(costsDir || outDir, { recursive: true });
  const csv = path.join(costsDir || outDir, 'cut_through_costs.csv');
  const u = usage || {};
  if (!fs.existsSync(csv)) fs.writeFileSync(csv, `${COST_HEADER}\n`);
  else {
    const text = fs.readFileSync(csv, 'utf8');
    const nl = text.indexOf('\n');
    const head = (nl < 0 ? text : text.slice(0, nl)).trim();
    if (head && head !== COST_HEADER && !head.includes(',minutes')) fs.writeFileSync(csv, `${COST_HEADER}${nl < 0 ? '\n' : text.slice(nl)}`);
  }
  const mins = Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 100) / 100 : '';
  fs.appendFileSync(csv, `${new Date().toISOString()},${label},${step},${model},${effort},${u.input_tokens || 0},${u.output_tokens || 0},` +
    `${u.cache_read_input_tokens || 0},${u.cache_creation_input_tokens || 0},${costOf(model, usage, factor)},${Math.round(seconds)},${mins},${kind || ''}\n`);
}

/**
 * The whole Claude planning step, live. Writes <run folder>/claude_edit_<LABEL>.json
 * (token ranges + reasons, client words) and <run folder>/removals_<LABEL>.json
 * (frame spans for place_cuts.py), appends <files folder>/cut_through_costs.csv.
 * Returns { removalsFile, lines, cost, problems }.
 */
async function planWithClaude(o) {
  const { outDir, costsDir, apiKey, client, log = () => {}, onEvent } = o;
  const ctx = preparePlan(o);
  const many = ctx.parts.length > 1;
  log(`Asking ${ctx.model} to edit the ${ctx.minutes.toFixed(1)}-minute recording (${ctx.nWords} words)` +
    (many ? ` in ${ctx.parts.length} parts of ~${Math.round(ctx.minutes / ctx.parts.length)} min` : '') + '…');
  const t0 = Date.now();
  const answers = new Array(ctx.parts.length);
  let failure = null;
  let next = 0;
  // live parts go a few at a time; one failing part fails the edit (the others are billed and logged)
  const worker = async () => {
    while (next < ctx.parts.length && !failure) {
      const k = next;
      next += 1;
      const p = ctx.parts[k];
      const started = Date.now();
      try {
        answers[k] = await askClaude({ apiKey, model: ctx.model, effort: ctx.effort, system: ctx.system, transcript: p.transcript, meta: p.meta,
          angles: ctx.angles, client, onEvent, signal: o.signal || null });
      } catch (err) {
        if (err.usage) {
          const m = err.model || ctx.model;
          logCost({ costsDir, outDir, label: ctx.label, step: err.canceled ? 'solo_plan_canceled' : 'solo_plan_failed', model: m, effort: ctx.effort, usage: err.usage, seconds: (Date.now() - started) / 1000,
            minutes: many ? p.minutes : (o.minutes || ctx.minutes), kind: o.kind });
          err.message += ` (billed $${costOf(m, err.usage)})`;
        }
        if (many) err.message = `part ${k + 1} of ${ctx.parts.length}: ${err.message}`;
        failure = failure || err;
        return;
      }
      logCost({ costsDir, outDir, label: ctx.label, step: 'solo_plan', model: answers[k].model, effort: ctx.effort, usage: answers[k].usage, seconds: (Date.now() - started) / 1000,
        minutes: many ? p.minutes : (o.minutes || ctx.minutes), kind: o.kind || (ctx.delivery === 'convo' ? 'convo' : 'solo') });
      if (many) log(`  part ${k + 1} of ${ctx.parts.length} back (${p.minutes.toFixed(1)} min)`);
    }
  };
  await Promise.all(Array.from({ length: Math.min(PART_PARALLEL, ctx.parts.length) }, worker));
  if (failure) throw failure;
  const seconds = Math.round((Date.now() - t0) / 1000);
  return finishPlan(ctx, many ? mergeParts(ctx, answers) : answers[0], { outDir, seconds, via: many ? `${ctx.parts.length} parts` : '' });
}

/**
 * Claude's answer → the edit files place_cuts.py reads. `factor` = what the call cost relative to
 * the live price (0.5 for a batch), for the report line.
 */
function finishPlan(ctx, res, { outDir, seconds = 0, factor = 1, via = '' }) {
  const { label, tokens, s0, e0, frameSec, angles, effort, delivery, direction, energy } = ctx;
  const v = validateRemovals(res.parsed.removals, tokens.length);
  const { problems } = v;
  problems.unshift(...(res.problems || []));
  const { ok, slid } = slideSplices(tokens, v.ok);
  const spans = toFrameSpans(tokens, ok, { start: s0, end: e0 });
  const sv = validateShots(res.parsed.shots, ok, tokens.length, angles);
  problems.push(...sv.problems);
  const shots = toFrameShots(tokens, sv.ok, ok);
  const cost = costOf(res.model, res.usage, factor);
  const notes = (res.parsed.notes || []).map((n) => (typeof n === 'string' ? { at: null, note: n } : n));
  // beats → the end frame of each thought's last word (words only; a removed word can't end a kept thought)
  const removedTok = (i) => ok.some((r) => r.from <= i && i <= r.to);
  const beats = [...new Set((res.parsed.beats || []).filter((i) => Number.isInteger(i) && tokens[i] && tokens[i].kind === 'w' && !removedTok(i)))]
    .sort((a, b) => a - b);
  const review = notes.filter((n) => Number.isInteger(n.at) && tokens[n.at])
    .map((n) => ({ frame: Math.floor(tokens[n.at].s), note: String(n.note || '').slice(0, 300) }));

  const claudeFile = path.join(outDir, `claude_edit_${label}.json`);
  const removalsFile = path.join(outDir, `removals_${label}.json`);
  fs.writeFileSync(claudeFile, JSON.stringify({
    label, model: res.model, effort, delivery, direction: String(direction || '').trim() || undefined, energy_hints: !!energy, seconds, usage: res.usage, cost_usd: cost, range: [s0, e0],
    shots: sv.ok.map((x) => ({ ...x, at: clock(tokens[x.from].s * frameSec),
      words: tokens.slice(x.from, x.from + 6).map((t) => t.text || '⟨sound⟩').join(' ') })),
    removals: ok.map((r) => ({ ...r, words: tokens.slice(r.from, r.to + 1).map((t) => (t.kind === 'u' ? '⟨unheard⟩' : t.text)).join(' '),
      at: clock(tokens[r.from].s * frameSec) })),
    beats: beats.map((i) => ({ at: clock(tokens[i].e * frameSec), words: tokens.slice(Math.max(0, i - 5), i + 1).map((t) => t.text || '⟨sound⟩').join(' ') })),
    notes: notes.map((n) => ({ ...n, time: Number.isInteger(n.at) && tokens[n.at] ? clock(tokens[n.at].s * frameSec) : null })), problems
  }, null, 1));
  fs.writeFileSync(removalsFile, JSON.stringify({ start: s0, end: e0, delivery, removals: spans, shots, review,
    pauses: PAUSES[delivery] || null, beats: beats.map((i) => tokens[i].e) }, null, 1));
  // a copy per model, so an Opus and a Sonnet edit of the same day can be compared
  fs.copyFileSync(claudeFile, path.join(outDir, `claude_edit_${label}_${String(res.model).replace(/[^A-Za-z0-9_.-]+/g, '_')}.json`));

  const byKind = {};
  ok.forEach((r) => { byKind[r.kind] = (byKind[r.kind] || 0) + 1; });
  const removedSec = spans.reduce((a, x) => a + (x.to - x.from), 0) * frameSec;
  const lines = [
    `Claude (${res.model}, effort ${effort}, ${delivery}${via ? `, ${via}` : ''}): ${ok.length} removals (${Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join(', ') || 'none'}), ` +
      `${removedSec.toFixed(0)} s removed, ${sv.ok.length} shots — ${seconds}s, $${cost.toFixed(3)} (${(res.usage || {}).input_tokens || 0} in / ${(res.usage || {}).output_tokens || 0} out tokens)`,
    ...ok.map((r) => `  ${r.from}–${r.to} [${clock(tokens[r.from].s * frameSec)}] ${r.kind}: ${r.reason}`),
    ...slid.map((x) => `  retake plays whole: ${x.from}–${x.to} moved back ${x.k} word(s) over "${x.words}"`),
    ...(beats.length ? [`  beats: ${beats.length} (a few more frames of air after a finished thought)`] : []),
    ...notes.map((n) => `  check${Number.isInteger(n.at) && tokens[n.at] ? ` [${clock(tokens[n.at].s * frameSec)}]` : ''}: ${n.note}`),
    ...problems.map((p) => `  ⚠ ${p}`)
  ];
  return { removalsFile, claudeFile, lines, cost, problems };
}

module.exports = { planWithClaude, preparePlan, finishPlan, slideSplices, mergeParts, partRanges, manuscriptSlice, readMessage, makeClient, logCost, renderTranscript, costOf,
  DEFAULT_MODEL, DELIVERY, PRICES, PART };
