// The project-wide pass: open timeline first, one at a time, a second press refused, errors end it cleanly.
const assert = require('assert');
const { createMarkerVisibility } = require('../electron/workers/marker_visibility');
const { toRequestEnvelope, validateRequestEnvelope } = require('../electron/orchestrator/contracts');

(async () => {
  const sent = [];
  const progress = [];
  let saved = 0;
  let failAt = null;
  const mv = createMarkerVisibility({
    dir: '/x',
    onProgress: (p) => progress.push(p && `${p.done}/${p.total}`),
    send: async (p) => {
      validateRequestEnvelope(toRequestEnvelope(p, 'resolve'));
      sent.push(p);
      if (p.action === 'state') return { data: { project_uid: 'u', count: 3, current: 2, markers: saved } };
      if (p.index === failAt) throw new Error('Another project was opened in Resolve');
      if (p.action === 'hide') { saved += 2; return { data: { hidden: 2, failed: 0 } }; }
      if (p.action === 'show') { saved -= 2; return { data: { shown: 2, dropped: 0, failed: 0 } }; }
      return { data: {} };
    },
  });
  assert.strictEqual((await mv.state()).hidden, false);
  const going = mv.set(true);
  await assert.rejects(mv.set(false), /Already working/);
  const r = await going;
  assert.deepStrictEqual([r.hidden, r.timelines], [6, 3]);
  assert.deepStrictEqual(sent.filter((p) => p.action === 'hide').map((p) => p.index), [2, 1, 3]);
  assert.deepStrictEqual(progress, ['0/3', '1/3', '2/3', '3/3', null]);
  assert.strictEqual((await mv.state()).hidden, true);
  failAt = 3;
  await assert.rejects(mv.set(false), /Another project/);
  assert.ok(!sent.some((p) => p.action === 'finish'));
  const s = await mv.state();
  assert.deepStrictEqual([s.hidden, s.running], [true, null]);   // still some saved: the button stays on Show
  console.log('marker visibility pass: all passed');
})().catch((err) => { console.error(err); process.exit(1); });
