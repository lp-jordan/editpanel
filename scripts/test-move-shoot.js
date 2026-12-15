'use strict';
/** Move a planned shoot to another Resolve project, then build it there (the real engine, a stand-in Resolve):
 *  node scripts/test-move-shoot.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCutThrough } = require('../electron/workers/cut_through');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-move-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  const pipe = path.join(TMP, 'pipe');
  const runs = path.join(TMP, "[1] ACTIVE's é", 'cutthrough');
  const runs2 = path.join(TMP, 'other');
  const shoot = path.join(TMP, 'Jason');
  for (const d of [pipe, runs, runs2, shoot]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(pipe, 'prepare_multicam.py'), '');
  const dir = path.join(runs, 'WRONG', 'J');
  fs.mkdirSync(dir, { recursive: true });
  const asPython = (o) => JSON.stringify(o).replace(/[\u0080-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
  const put = (d, name, text, at) => { fs.writeFileSync(path.join(d, name), text); fs.utimesSync(path.join(d, name), at, at); };
  put(dir, 'day_J.json', asPython({ label: 'J', multicam: 'J', project: 'WRONG', source: 'folder', punch: null, angles: ['Camera 1', 'Camera 2'], fps: 24, frame_sec: [1, 24],
    tc_start_sec: 0, start_tc: '00:00:00:00', length_sec: 60, recordings: [], picture_clips: [], mics: [], folder: shoot }), 1000);
  put(dir, 'words_J.json', JSON.stringify({ label: 'J', words: [] }), 2000);
  put(dir, 'J_plan.json', asPython({ multicam: 'J', fps: 24, video: [], review_file: path.join(dir, 'review_J.json'), near: `${dir}2/x.json` }), 3000);

  const item = { folder: shoot, label: 'J', project: 'WRONG', roles: {}, ltcChannel: 7, shiftFrames: 0, status: 'ready', phase: 'plan',
    done: { wait: true, prep: true, transcribe: true, videos: true, plan: true }, error: null, result: { planned: 1 }, addedAt: 1 };
  let prefs = { cutThrough: { pipelineDir: pipe, wxPython: 'python3', runFolders: { WRONG: runs, RIGHT: runs },
    angleRoles: { WRONG: { 'Camera 1': 'side', 'Camera 2': 'closeup' }, RIGHT: { 'Camera 1': 'wide', 'Camera 2': 'other' } },
    angleRules: { WRONG: { [shoot]: [{ from: 'Camera 1', to: 'Camera 2' }] } }, headless: { items: [item] } } };
  const sent = [];
  const c = createCutThrough({
    sendWorkerRequest: async (p) => {
      if (p.cmd === 'ct_list_multicams') return { data: { multicams: [], audio_timelines: [] } };
      if (p.cmd !== 'ct_run_step') return { data: {} };
      sent.push(p.settings.OUT_DIR);
      await sleep(20);
      return { data: { lines: ['ok'], error: null } };
    },
    broadcast: () => {}, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; },
    pythonCmd: 'python3', desktopDir: path.join(TMP, 'desk'), filesDir: path.join(TMP, 'files'), packRoot: path.join(TMP, 'pack'), getPack: () => null
  });
  const it = () => c.snapshot().headless.items[0];
  const open = async (name) => { c.onProject(name); await sleep(30); };
  const go = (to) => c.headlessMove({ label: 'J', project: it().project, to });
  const shows = () => { c.select({ mc: shoot, label: 'J', source: 'folder' }); return c.snapshot(); };

  await open('WRONG');
  const before = shows();
  await open('RIGHT');
  assert.throws(() => c.headlessBuildAll({ labels: ['J'] }), /Open WRONG/);
  assert.throws(() => go('ELSE'), /RIGHT is open in Resolve now/);

  // a run by that name is already there: nothing moves
  const to = path.join(runs, 'RIGHT', 'J');
  fs.mkdirSync(to, { recursive: true });
  fs.writeFileSync(path.join(to, 'mine.txt'), 'x');
  assert.throws(() => go('RIGHT'), /already a run in/);
  assert.ok(it().project === 'WRONG' && fs.existsSync(path.join(dir, 'J_plan.json')) && fs.existsSync(path.join(to, 'mine.txt')));
  fs.rmSync(to, { recursive: true });

  // it goes wrong half way: everything is back where it was
  const write = fs.writeFileSync;
  let hit = 0;
  fs.writeFileSync = (f, ...a) => { if (String(f).endsWith('day_J.json') && !hit) { hit = 1; throw new Error('disk full'); } return write(f, ...a); };
  assert.throws(() => go('RIGHT'), /disk full/);
  fs.writeFileSync = write;
  assert.ok(hit && it().project === 'WRONG' && !fs.existsSync(to));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'J_plan.json'), 'utf8')).review_file, path.join(dir, 'review_J.json'));
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'day_J.json'), 'utf8')).project, 'WRONG');

  // the move
  go('RIGHT');
  assert.deepStrictEqual([it().project, it().status, it().runDir], ['RIGHT', 'ready', to]);
  assert.ok(!fs.existsSync(dir));
  const plan = JSON.parse(fs.readFileSync(path.join(to, 'J_plan.json'), 'utf8'));
  assert.deepStrictEqual([plan.review_file, plan.near], [path.join(to, 'review_J.json'), `${dir}2/x.json`]);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(to, 'day_J.json'), 'utf8')).project, 'RIGHT');
  assert.deepStrictEqual(['day_J.json', 'words_J.json', 'J_plan.json'].map((n) => fs.statSync(path.join(to, n)).mtimeMs / 1000), [1000, 2000, 3000], 'times kept');
  const after = shows();
  assert.deepStrictEqual(after.angleRoles, before.angleRoles, 'the roles it was planned with');
  assert.deepStrictEqual(after.angleRules, before.angleRules);
  assert.strictEqual(prefs.cutThrough.headlessRuns.J.project, 'RIGHT');
  assert.strictEqual(prefs.cutThrough.labelProjects.J, 'RIGHT');
  console.log('✓ move: files, paths, times, roles and rules go along; a failed move changes nothing');

  // there and back, into a different run folder that can't be renamed to (another drive): copied
  prefs.cutThrough.runFolders.WRONG = runs2;
  await open('WRONG');
  const rename = fs.renameSync;
  fs.renameSync = () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); };
  go('WRONG');
  fs.renameSync = rename;
  const dir2 = path.join(runs2, 'WRONG', 'J');
  assert.strictEqual(it().runDir, dir2);
  assert.strictEqual(fs.statSync(path.join(dir2, 'words_J.json')).mtimeMs, 2000000);
  assert.strictEqual(JSON.parse(fs.readFileSync(path.join(dir2, 'J_plan.json'), 'utf8')).review_file, path.join(dir2, 'review_J.json'));
  assert.ok(fs.existsSync(path.join(to, 'words_J.json')), 'a copy leaves the first one');
  console.log('✓ move: to another drive it is copied, times kept');

  // it builds where it is now, and then stays there
  c.headlessBuildAll({ labels: ['J'] });
  while (c.snapshot().buildAll) await sleep(20);
  assert.ok(it().built.ok, it().built.error);
  assert.ok(sent.length && sent.every((d) => d === dir2), sent.join());
  await open('RIGHT');
  assert.throws(() => go('RIGHT'), /already built in WRONG/);
  // the run folder can't be reached: say so, rather than start over in an empty one
  delete it().built;
  prefs.cutThrough.runFolders.WRONG = path.join(TMP, 'gone');
  assert.throws(() => c.headlessMove({ label: 'J', project: 'WRONG', to: 'RIGHT' }), /Run folder not found|already built/);
  console.log('✓ move: builds in the new project; a built shoot stays');
  fs.rmSync(TMP, { recursive: true, force: true });
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
