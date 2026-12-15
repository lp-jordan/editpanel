/** renderAudio: waits for Resolve to begin, asks again, still gives up on a render that never starts or never ends. */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { renderAudio } = require('../electron/workers/cut_through_score');

async function run(status, { startMs = 5000 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-render-'));
  const out = { starts: 0, polls: 0, logs: [], deleted: false };
  try {
    const res = await renderAudio({ pollMs: 1, startMs, phase: () => {}, log: (l) => out.logs.push(l), isCanceled: () => false,
      ask: async (p) => {
        if (p.cmd === 'ct_render_audio' && p.action === 'queue') return { jobs: [{ job_id: 'j1', name: '1A' }], format: 'wav' };
        if (p.cmd === 'ct_render_audio') { out.deleted = true; return {}; }
        if (p.cmd === 'start_render') { out.starts += 1; return { result: true }; }
        if (p.cmd === 'render_status') { out.polls += 1; return status(out, dir); }
        return {};
      } }, ['1A'], dir);
    return { ...out, outputs: res.outputs, notes: res.notes };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const job = (status, percent, terminal) => ({ job_id: 'j1', status, percent, terminal });
const waiting = { rendering: false, all_terminal: false, jobs: [job('Ready', 0, false)] };
const file = (dir) => fs.writeFileSync(path.join(dir, '1A.wav'), 'x');

(async () => {
  const slow = await run((o, dir) => {
    if (o.polls <= 12) return waiting;                                  // Resolve still busy after the Build
    if (o.polls <= 14) return { rendering: true, all_terminal: false, jobs: [job('Rendering', 40, false)] };
    file(dir);
    return { rendering: false, all_terminal: true, jobs: [job('Complete', 100, true)] };
  });
  assert.ok(slow.outputs['1A'], 'a slow start is waited for');
  assert.ok(slow.starts > 1, 'the start is asked for again');
  const never = await run(() => waiting, { startMs: 40 });
  assert.deepStrictEqual(never.outputs, {});
  assert.ok(/didn't start/.test(never.logs.join()) && never.deleted && never.notes.length === 1);
  const loop = await run((o, dir) => {                                  // finished, but never reports a final status
    if (o.polls === 1) return { rendering: true, all_terminal: false, jobs: [job('Rendering', 90, false)] };
    file(dir);
    return { rendering: false, all_terminal: false, jobs: [job('Rendering', 99, false)] };
  });
  assert.ok(loop.outputs['1A'] && loop.polls === 4 && loop.starts === 1, 'no final status: three idle polls, then the file counts');
  const quick = await run((o, dir) => { file(dir); return waiting; });  // done between polls
  assert.ok(quick.outputs['1A'] && quick.starts === 1, 'a finished file is not rendered again');
  console.log('✓ audio render: slow start, never starts, no final status, done between polls');
})().catch((e) => { console.error(e); process.exit(1); });
