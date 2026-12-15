'use strict';
/**
 * Cut-through round 2 (Jordan, 2026-12-02): Build runs straight into it, unattended.
 *
 *   1. read every built timeline back; it must still match its plan (else it's left alone)
 *   2. render each one's audio: what Jordan would hear in review
 *   3. refine_check.py (pack Python) listens: false doubles to give back (keep=), gaps to trim (trim=);
 *      everything else it hears goes in the report only
 *   4. each video with fixes is placed again: the first build's plan is reproduced first (placer +
 *      Check's second pass, exactly as Plan made it; a video that doesn't reproduce is left as built),
 *      then placed with the round-2 keeps / trims added. The placer re-fits the angles, so a camera
 *      change a false double's cut forced goes with the cut. The first plan is kept as
 *      <plan>__round1.json.
 *   5. round2_rebuild.py (Resolve) rebuilds every video, checks the rebuild, removes the first build by
 *      ID — or puts the first build back, and then the plans go back too.
 * Report: refine_<label>.txt / .json in the run folder. No Claude call, nothing to pay.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { planMatch } = require('./cut_through_compare');
const { renderAudio } = require('./cut_through_score');
const { readJson, picturePieces } = require('./cut_through_util');

const MATCH = 0.9;               // a built timeline must still cover its plan this well to be refined

const round1Of = (plan) => plan.replace(/\.json$/i, '__round1.json');

/** Share of [a, b) covered by the spans [[in, out], ...]. */
function covered(spans, a, b) {
  let n = 0;
  for (const [x, y] of spans) n += Math.max(0, Math.min(b, y) - Math.max(a, x));
  return b > a ? n / (b - a) : 0;
}

function sameShots(p, q) {
  const a = (p && p.video) || [];
  const b = (q && q.video) || [];
  return a.length === b.length && a.every((v, i) => v.in === b[i].in && v.out === b[i].out && v.angle === b[i].angle);
}

/**
 * ctx: { label, dir, files: {words, levels}, videos: [{name, plan, o}] (o = the placer options Plan used),
 *        ask, phase, log, isCanceled, runPack(args), runPlacer(o), firstPass(planFile, video) → {trims, keeps},
 *        rebuild(planFiles) → {error, lines}, refineScript, seqBin, tmpRoot }
 * Returns { report: [lines], data, rebuilt }.
 */
async function runRound2(ctx) {
  const { label, dir, ask, phase, log } = ctx;
  const notes = [];
  const lines = [];
  const say = (l) => { lines.push(l); log(l); };

  // 1. read back
  phase('Round 2: reading the built timelines');
  const built = [];
  for (const v of ctx.videos) {
    const plan = readJson(v.plan);
    let tl = null;
    try { tl = await ask({ cmd: 'ct_read_timeline', name: v.name }); } catch (err) { notes.push(`${v.name}: ${err.message}`); continue; }
    const m = plan ? planMatch(tl, plan) : 0;
    if (m < MATCH) { notes.push(`${v.name}: doesn't match its plan (${Math.round(m * 100)}%), left as built`); continue; }
    built.push({ ...v, data: plan, tl });
  }
  if (!built.length) return { report: ['Round 2: no built timeline to check', ...notes], data: null, rebuilt: false };
  if (ctx.isCanceled()) return null;

  // 2. render
  const tmp = path.join(ctx.tmpRoot || os.tmpdir(), 'editpanel-ct-round2', label.replace(/[^\w.-]+/g, '_'));
  fs.rmSync(tmp, { recursive: true, force: true });
  fs.mkdirSync(tmp, { recursive: true });
  let analysed = null;
  try {
    const { outputs, notes: rn } = await renderAudio(ctx, built.map((b) => b.name), tmp);
    if (!outputs) return null;
    notes.push(...rn);
    const ready = built.filter((b) => outputs[b.name]);
    if (!ready.length) throw new Error(`No audio render finished${rn.length ? ` (${rn[0]})` : ''}`);

    // 3. listen
    phase('Round 2: listening to every cut');
    const out = path.join(dir, `refine_${label}.json`);
    const job = path.join(dir, `refine_job_${label}.json`);
    fs.writeFileSync(job, JSON.stringify({ words: ctx.files.words, levels: ctx.files.levels, out,
      timelines: ready.map((b) => {
        const rem = readJson(b.o.removalsFile) || {};
        const pz = rem.pauses || {};
        return { name: b.name, audio: outputs[b.name], fps: b.tl.fps, start_frame: b.tl.start_frame,
          pieces: picturePieces(b.tl, b.data.multicam), plan: b.plan,
          pause_max: pz.max || null, pause_left: pz.left || null, head: pz.head || null, tail: pz.tail || null };
      }) }, null, 1), 'utf8');
    try { fs.unlinkSync(out); } catch (_) { /* first run */ }
    const run = await ctx.runPack([ctx.refineScript, job]);
    if (ctx.isCanceled()) return null;
    analysed = readJson(out);
    if (!analysed) throw new Error(run.error || `refine_check.py ended (${run.code}) without writing its file`);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }

  // 4. place again with the fixes
  const rows = [];
  for (const t of analysed.timelines || []) {
    const b = built.find((x) => x.name === t.name);
    const row = { name: t.name, findings: t.findings || [], keeps: t.keeps || [], trims: t.trims || [], error: t.error || null, changed: false };
    rows.push(row);
    if (row.error || (!row.keeps.length && !row.trims.length)) continue;
    phase(`Round 2: placing ${t.name} again`);
    const r1 = round1Of(b.plan);
    fs.copyFileSync(b.plan, r1);
    const scratch = path.join(dir, `round2_scratch_${path.basename(b.plan)}`);
    const scratchReview = scratch.replace(/\.json$/i, '_review.json');
    const o = { ...b.o, planFile: scratch, reviewFile: scratchReview };
    // reproduce the first build's plan (placer + Check's second pass), so only round 2's fixes differ
    let res = await ctx.runPlacer(o);
    const first = res.code === 0 ? ctx.firstPass(scratch, b) : null;
    if (first && (first.trims.length || first.keeps.length)) res = await ctx.runPlacer({ ...o, trims: first.trims, keeps: first.keeps });
    const again = res.code === 0 ? readJson(scratch) : null;
    for (const p of [scratch, scratchReview]) { try { fs.unlinkSync(p); } catch (_) { /* not written */ } }
    if (!first || !again || !sameShots(again, b.data)) {
      fs.rmSync(r1, { force: true });
      row.error = 'the first build\'s plan didn\'t come out the same when placed again; left as built';
      continue;
    }
    res = await ctx.runPlacer({ ...b.o, trims: [...first.trims, ...row.trims.map(([x, y]) => [x, y])],
      keeps: [...first.keeps, ...row.keeps.map(([x, y]) => [x, y])] });
    const now = res.code === 0 ? readJson(b.plan) : null;
    if (!now) {
      fs.copyFileSync(r1, b.plan);
      fs.rmSync(r1, { force: true });
      row.error = `placer failed (${res.error || res.code}); left as built`;
      continue;
    }
    const kept = (now.video || []).map((v) => [v.in, v.out]);
    row.keeps = row.keeps.map(([x, y, why]) => ({ from: x, to: y, why, done: covered(kept, x, y) >= 0.8 }));
    row.trims = row.trims.map(([x, y, why]) => ({ from: x, to: y, why, done: covered(kept, x, y) <= 0.2 }));
    row.changed = !sameShots(now, b.data);
    if (!row.changed) {                               // nothing moved: keep the plan byte for byte
      fs.copyFileSync(r1, b.plan);
      fs.rmSync(r1, { force: true });
    }
    row.shots = [(b.data.video || []).length, (now.video || []).length];
  }
  if (ctx.isCanceled()) return null;

  // 5. rebuild, check, swap
  const changed = rows.filter((r) => r.changed);
  let rebuilt = false;
  let rebuildError = null;
  if (changed.length) {
    phase(`Round 2: rebuilding ${ctx.videos.length} video(s)`);
    const out = await ctx.rebuild(ctx.videos.map((v) => [v.plan, v.name]));
    const result = readJson(path.join(dir, `round2_${label}.json`));
    rebuilt = Boolean(result && result.ok && result.at * 1000 >= ctx.startedAt - 2000);
    if (!rebuilt) {
      rebuildError = out.error || 'the rebuild didn\'t replace the first build (see round2 report)';
      for (const r of changed) {                     // the first build stands: so do its plans
        const b = built.find((x) => x.name === r.name);
        try { fs.copyFileSync(round1Of(b.plan), b.plan); fs.rmSync(round1Of(b.plan), { force: true }); } catch (_) { /* nothing to put back */ }
      }
    }
  }

  // report
  const count = (k) => rows.reduce((n, r) => n + r.findings.filter((f) => f.kind === k).length, 0);
  const given = rows.reduce((n, r) => n + r.keeps.filter((k) => k.done).length, 0);
  const trimmed = rows.reduce((n, r) => n + r.trims.filter((k) => k.done).length, 0);
  say(`Round 2 listened to ${rows.length} video(s): ${count('false_double')} false double(s), ${count('gap') + count('head_air') + count('tail_air')} gap(s)`);
  if (!changed.length) say('Nothing to fix: the first build stays');
  else if (rebuilt) say(`✓ Rebuilt with fixes in ${changed.length} video(s): ${given} word(s) given back, ${trimmed} gap(s) trimmed; first build removed`);
  else say(`✗ Rebuild didn't go through, first build kept: ${rebuildError}`);
  for (const r of rows) {
    const bits = [];
    if (r.keeps.length) bits.push(`given back ${r.keeps.filter((k) => k.done).length}/${r.keeps.length}`);
    if (r.trims.length) bits.push(`trimmed ${r.trims.filter((k) => k.done).length}/${r.trims.length}`);
    const heard = r.findings.filter((f) => !['false_double', 'gap', 'head_air', 'tail_air'].includes(f.kind)).length;
    if (heard) bits.push(`${heard} other thing(s) heard (report only)`);
    say(`  ${r.name}: ${bits.join(', ') || 'clean'}${r.error ? ` — ${r.error}` : ''}`);
  }
  for (const n of notes) say(`  note: ${n}`);
  const report = path.join(dir, `refine_${label}.txt`);
  const detail = rows.flatMap((r) => [``, r.name, ...r.findings.map((f) => `  ${f.rec}  ${f.kind}  ${f.word || f.text || f.why || (f.frames ? `${f.frames} fr` : '')}${f.fix ? `  → ${f.fix}` : ''}`)]);
  fs.writeFileSync(report, [...lines, ...detail].join('\n') + '\n', 'utf8');
  fs.writeFileSync(path.join(dir, `refine_${label}_summary.json`), JSON.stringify({ label, at: Date.now(), rebuilt, rebuildError, rows, notes }, null, 1), 'utf8');
  return { report: lines, reportFile: report, rebuilt, data: { videos: rows.length, changed: changed.length, given, trimmed, rebuilt } };
}

module.exports = { runRound2, covered, sameShots, round1Of };
