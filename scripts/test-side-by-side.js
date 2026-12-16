'use strict';
/** Build one shoot while the background run works on another (the real engine, stand-in scripts and Resolve):
 *  node scripts/test-side-by-side.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCutThrough } = require('../electron/workers/cut_through');
const { createHeadless } = require('../electron/workers/cut_through_headless');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-side-'));
const PY = process.env.CT_TEST_PYTHON || 'python3';
const PROJECT = 'Proj';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what, ms = 15000) => {
  const t0 = Date.now();
  while (!fn()) { if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await sleep(20); }
};

(async () => {
  const pipe = path.join(TMP, 'pipeline');
  const runs = path.join(TMP, 'runs');
  const shoots = Object.fromEntries(['A', 'B'].map((n) => [n, path.join(TMP, `shoot${n}`)]));
  for (const d of [pipe, runs, ...Object.values(shoots)]) fs.mkdirSync(d, { recursive: true });
  for (const d of Object.values(shoots)) fs.writeFileSync(path.join(d, 'A001.MXF'), 'x');
  const day = (label) => ({ label, multicam: label, source: 'folder', punch: null, angles: ['Camera 1', 'Camera 2'], fps: 24, frame_sec: [1, 24],
    tc_start_sec: 0, start_tc: '00:00:00:00', length_sec: 60, recordings: [], picture_clips: [],
    mics: [{ angle: 'Camera 1', path: 'a.wav', from_sec: 0, to_sec: 60 }] });
  fs.writeFileSync(path.join(pipe, 'prepare_folder.py'), `import json, sys, os, time
a = dict(x.split("=", 1) for x in sys.argv[1:])
print("▸ Reading", flush=True)
time.sleep(0.3)
d = json.loads(${JSON.stringify(JSON.stringify(day('X')))})
d["label"] = d["multicam"] = a["LABEL"]
json.dump(d, open(os.path.join(a["OUT_DIR"], "day_%s.json" % a["LABEL"]), "w"))
`);
  fs.writeFileSync(path.join(pipe, 'transcribe.py'), `import json, sys, os, time
label = sys.argv[1]
out = [x for x in sys.argv if x.startswith("dir=")][0][4:]
print("Aligning words to the audio…", flush=True)
print("Aligning words to the audio 45%…", flush=True)
for _ in range(100):
    if os.path.exists(os.path.join(${JSON.stringify(TMP)}, "go")): break
    time.sleep(0.1)
json.dump({"label": label, "words": []}, open(os.path.join(out, "words_%s.json" % label), "w"))
`);
  fs.writeFileSync(path.join(pipe, 'prepare_multicam.py'), '');          // marks it as a pipeline folder
  // A is planned already
  const dirA = path.join(runs, PROJECT, 'A');
  const dirB = path.join(runs, PROJECT, 'B');
  fs.mkdirSync(dirA, { recursive: true });
  fs.writeFileSync(path.join(dirA, 'day_A.json'), JSON.stringify(day('A')));
  fs.writeFileSync(path.join(dirA, 'words_A.json'), JSON.stringify({ label: 'A', words: [] }));
  fs.writeFileSync(path.join(dirA, 'A_plan.json'), JSON.stringify({ multicam: 'A', fps: 24, video: [] }));
  const dayA = fs.readFileSync(path.join(dirA, 'day_A.json'), 'utf8');

  const item = (label, status) => ({ folder: shoots[label], label, project: PROJECT, roles: {}, ltcChannel: 7, shiftFrames: 0, delivery: '', direction: '',
    waitForIngest: false, waitForCards: false, status, phase: null, done: {}, error: null, result: null, addedAt: 1 });
  let prefs = { cutThrough: { pipelineDir: pipe, wxPython: PY, runFolders: { [PROJECT]: runs }, lposProjects: { [PROJECT]: { id: 'linked', name: 'Linked' } },
    headless: { items: [item('A', 'ready'), item('B', 'queued')] } } };
  const sent = [];
  const order = [];
  let building = 0;
  const done = [];
  const slates = [];
  const c = createCutThrough({
    sendWorkerRequest: async (p) => {
      if (p.cmd === 'ct_list_multicams') return { data: { multicams: [], audio_timelines: [], project: PROJECT } };
      if (p.cmd === 'list_timelines') return { data: { timelines: [] } };
      order.push(p.script || p.cmd);
      if (p.cmd === 'create_project_bins') throw new Error('no bins');      // never stops a Build
      if (p.cmd !== 'ct_run_step') return { data: {} };
      building += 1;
      sent.push({ script: p.script, label: p.settings.LABEL, dir: p.settings.OUT_DIR, bgLabel: (c.snapshot().bg || {}).label });
      await sleep(250);
      building -= 1;
      return { data: { lines: ['ok'], error: null } };
    },
    broadcast: () => {}, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; },
    pythonCmd: PY, desktopDir: path.join(TMP, 'desk'), filesDir: path.join(TMP, 'files'), packRoot: path.join(TMP, 'pack'), getPack: () => null,
    getLpos: () => ({ listProjects: async () => ({ projects: [{ id: 'linked', name: 'Linked' }] }), getSlateNotes: async (id) => { slates.push(id); return { notes: [] }; } }),
    onShootDone: (r) => done.push(r)
  });
  c.onProject(PROJECT);
  c.headlessRun({});
  await until(() => c.snapshot().bg && c.snapshot().bg.steps.transcribe.status === 'running', 'B transcribing');
  assert.strictEqual(c.isBusy(), false, 'the run does not hold Resolve');

  // aligning shows its own % (the words' 100% is gone)
  await until(() => (c.snapshot().bg.steps.transcribe.progress || {}).bar === 45, 'align %');
  const al = c.snapshot().bg.steps.transcribe.progress;
  assert.deepStrictEqual([al.stage, al.phase, al.overall], ['align', 'Aligning words to the audio', null]);
  assert.strictEqual(c.dashboardState().pct, 45);
  assert.strictEqual(c.snapshot().headless.items[0].runDir, path.join(runs, PROJECT, 'A'));
  // the run's shoot can't be put away; the others can, while it runs
  assert.throws(() => c.headlessFinish({ label: 'B', project: PROJECT }), /in the background run/);
  assert.throws(() => c.headlessRemove({ label: 'B', project: PROJECT }), /in the background run/);
  c.headlessFinish({ label: 'A', project: PROJECT });
  assert.ok(c.snapshot().headless.items[0].finishedAt);
  assert.throws(() => c.headlessBuildAll(), /Nothing ready/);
  c.headlessFinish({ label: 'A', project: PROJECT, done: false });

  // B is the run's; A is the page's
  assert.throws(() => c.select({ mc: shoots.B, label: 'B', source: 'folder' }), /in the background run/);
  assert.throws(() => c.setRunFolder({ folder: TMP }), /background run/);
  c.select({ mc: shoots.A, label: 'A', source: 'folder' });
  assert.strictEqual(c.snapshot().label, 'A');
  assert.strictEqual(c.snapshot().bg.label, 'B');

  c.headlessBuildAll({ labels: ['A'] });
  await until(() => building > 0, 'A building');
  const mid = c.snapshot();
  assert.strictEqual(mid.steps.build.status, 'running');
  assert.strictEqual(mid.bg.steps.transcribe.status, 'running', 'B still transcribing while A builds');
  await until(() => !c.snapshot().buildAll, 'A built');
  assert.deepStrictEqual(sent.map((x) => x.script), ['headless_media.py', 'build_rough_cut.py', 'delete_original_mc.py']);
  assert.deepStrictEqual(order.slice(0, 2), ['create_project_bins', 'headless_media.py'], 'the standard bins come first');
  assert.ok(sent.every((x) => x.label === 'A' && path.resolve(x.dir) === path.resolve(dirA) && x.bgLabel === 'B'), JSON.stringify(sent));
  const items = () => Object.fromEntries(c.snapshot().headless.items.map((x) => [x.label, x]));
  assert.strictEqual(items().A.built.ok, true, items().A.built.error);
  assert.strictEqual(items().B.status, 'running');
  assert.ok(!fs.existsSync(path.join(dirB, 'words_B.json')));

  fs.writeFileSync(path.join(TMP, 'go'), '');
  await c.headlessWhenIdle();
  assert.ok(fs.existsSync(path.join(dirB, 'words_B.json')), 'B transcribed into its own folder');
  assert.ok(!fs.existsSync(path.join(dirA, 'words_B.json')) && !fs.existsSync(path.join(dirB, 'A_plan.json')));
  assert.strictEqual(fs.readFileSync(path.join(dirA, 'day_A.json'), 'utf8'), dayA, 'A untouched by the run');
  // no recording date: it stops at the slate, and never borrows the slate linked to the Resolve project that's open
  assert.strictEqual(items().B.phase, 'videos');
  assert.ok(/no recording date/.test(items().B.error) && slates.length === 0, `${items().B.error} ${slates}`);
  assert.deepStrictEqual(done.map((r) => [r.label, r.status, r.more]), [['B', 'failed', false]]);
  assert.strictEqual(c.snapshot().bg, null);
  assert.strictEqual(c.snapshot().label, 'A', 'the page kept its shoot');
  assert.strictEqual(prefs.cutThrough.lastLabel, 'A');
  console.log('✓ side by side: A builds while B transcribes, each in its own folder; the page keeps its shoot');

  // ── Run while Build has the shoot: refused for that one ──
  fs.rmSync(path.join(TMP, 'go'));
  c.headlessBuildAll({ labels: ['A'] });
  c.headlessRun({});                                                          // B starts during A's Build
  await until(() => c.snapshot().bg, 'B running again');
  assert.ok(c.snapshot().buildAll, 'A still building');
  fs.writeFileSync(path.join(TMP, 'go'), '');
  await c.headlessWhenIdle();
  await until(() => !c.snapshot().buildAll, 'A built again');
  assert.strictEqual(items().A.status, 'ready');
  console.log('✓ side by side: a run can start during a Build, and leaves that shoot alone');

  // ── the first shoot is ready while the second still transcribes ──
  {
    const dirs = {};
    const state = {};
    let cur = null;
    const order = [];
    const files = () => dirs[cur];
    const touch = (p) => fs.writeFileSync(p, '{"punch":null}');
    let clock = 0;
    for (const n of ['A', 'B']) {
      const d = path.join(TMP, `h${n}`);
      fs.mkdirSync(d);
      dirs[n] = { day: path.join(d, 'day.json'), words: path.join(d, 'words.json'), videos: path.join(d, 'videos.json') };
      state[n] = { videos: [{ id: n, code: n, include: true }], batch: null };
    }
    const snap = () => ({ files: files(), steps: { prep: { status: 'done' }, transcribe: { status: 'done' }, plan: { status: 'done' } }, videos: state[cur], slateAngle: null, day: {} });
    let flaky = 1;
    const eng = { sanitizeLabel: (l) => l, hasRunFolder: () => true, saveHeadless: () => {}, busy: () => null, holdProject: () => {}, useProject: () => {}, restoreProject: () => {},
      select: ({ label }) => { cur = label; }, snapshot: snap, cancel: () => {},
      runPrep: async () => { order.push(`prep ${cur}`); clock += 120000; touch(files().day); return snap(); },
      runTranscribe: async () => { order.push(`transcribe ${cur}`); clock += 120000; touch(files().words); return snap(); },
      findVideos: async () => { touch(files().videos); return snap(); },
      prepareBatch: async () => { state[cur].batch = { status: 'draft', estimate: 1 }; return snap(); },
      submitBatch: async () => { state[cur].batch = { status: 'in_progress', id: `b${cur}`, collected: false }; return snap(); },
      refreshBatch: async () => {
        if (flaky) { flaky -= 1; throw new Error('Connection error.'); }          // a dropped connection isn't a failed shoot
        state[cur].batch = { ...state[cur].batch, status: 'ended', collected: true };
        state[cur].videos[0].plan = { status: 'planned' };
        return snap();
      } };
    let p2 = { cutThrough: { headless: { items: [item('A', 'queued'), item('B', 'queued')] } } };
    const h = createHeadless({ eng, getPrefs: () => p2, setPrefs: (p) => { p2 = { ...p2, ...p }; }, emit: () => {}, now: () => clock,
      sleep: async (ms) => { clock += ms; }, onShoot: (it, more) => order.push(`${it.status} ${it.label}${more ? ' (more)' : ''}`) });
    h.run();
    await h.whenIdle();
    assert.deepStrictEqual(order, ['prep A', 'transcribe A', 'prep B', 'transcribe B', 'ready A (more)', 'ready B'].sort((x, y) => order.indexOf(x) - order.indexOf(y)));
    assert.ok(order.indexOf('ready A (more)') < order.indexOf('ready B') && order.indexOf('ready A (more)') > 0, order.join(', '));
    assert.ok(order.indexOf('ready A (more)') <= order.indexOf('transcribe B'), `A is ready before the queue ends: ${order.join(', ')}`);
    console.log('✓ queue: each shoot is ready as soon as its plan is back; a dropped connection is asked again');
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('all passed');
  process.exit(0);
})().catch((err) => { console.error(err); process.exit(1); });
