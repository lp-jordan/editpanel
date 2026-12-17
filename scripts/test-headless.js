'use strict';
/** Offline tests for electron/workers/cut_through_headless.js:  node scripts/test-headless.js */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createHeadless, scanFolder, probeTakes } = require('../electron/workers/cut_through_headless');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ct-headless-'));
const shoot = path.join(TMP, 'Session');
for (const [rel, bytes] of [['CAM 1/A001.MXF', 10], ['CAM 2/B001.MP4', 10], ['CAM 6/S001.MP4', 5],
  ['AUDIO/CQ-MT001/01MIC1.WAV', 4], ['AUDIO/CQ-MT001/07MIC7.WAV', 4], ['AUDIO/CQ-MT002/01MIC1.WAV', 4], ['notes.txt', 1]]) {
  fs.mkdirSync(path.dirname(path.join(shoot, rel)), { recursive: true });
  fs.writeFileSync(path.join(shoot, rel), Buffer.alloc(bytes));
}

(async () => {
  // ── every script the engine sends to Resolve is one the worker will run (Apollo's Build, 2026-12-14) ──
  {
    const root = path.join(__dirname, '..');
    const engine = fs.readFileSync(path.join(root, 'electron/workers/cut_through.js'), 'utf8');
    const worker = fs.readFileSync(path.join(root, 'helper/commands/cut_through.py'), 'utf8');
    const allowed = new Set((/ALLOWED_STEPS = \{([^}]*)\}/.exec(worker)[1].match(/[\w]+\.py/g)) || []);
    const sent = new Set([...engine.matchAll(/(?:runStep|workerStep)\('\w+', '(\w+\.py)'|script: '(\w+\.py)'/g)].map((m) => m[1] || m[2]));
    assert.ok(sent.size >= 7, [...sent].join());
    for (const n of sent) {
      assert.ok(allowed.has(n), `${n} is not in the worker's ALLOWED_STEPS`);
      assert.ok(fs.existsSync(path.join(root, 'cut_through', n)), `${n} is missing`);
    }
    console.log(`✓ worker runs all ${sent.size} scripts the engine sends it`);
  }

  // ── the folder scan ──
  const sc = scanFolder(shoot);
  assert.deepStrictEqual(sc.cameras, { 1: 1, 2: 1, 6: 1 });
  assert.strictEqual(sc.takes, 2);
  assert.deepStrictEqual(sc.channels, [1, 7]);
  assert.strictEqual(sc.files, 7);
  console.log('✓ scan: cameras by CAM folder, mixer takes and channels');

  const real = path.join(TMP, '12-14-26');
  for (const [rel, bytes] of [['4K/A CAM/451_1659.MXF', 10], ['4K/C CAM/C3159.MP4.ci-1797269166719.ingesting', 10],
    ['Sess/CAM 1/Sess CAM 1 01.mp4', 5], ['Sess/CAM 6/Sess CAM 6 01.mp4', 5], ['AUDIO/CQ-MT010/07IP7.WAV', 4]]) {
    fs.mkdirSync(path.dirname(path.join(real, rel)), { recursive: true });
    fs.writeFileSync(path.join(real, rel), Buffer.alloc(bytes));
  }
  const rs = scanFolder(real);
  assert.deepStrictEqual(rs.cameras, { 1: 1 });
  assert.deepStrictEqual(rs.atem, { 1: 1, 6: 1 });
  assert.strictEqual(rs.copying, 1);
  assert.strictEqual(rs.files, 4);
  console.log('✓ scan: letter folders, the ATEM recording, copies in progress');

  // ── a later day's shoot inside this one's folder is left out (Jason Huggins, 2026-12-17) ──
  const put = (root, rels) => rels.forEach((rel) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), Buffer.alloc(4));
  });
  const day = ['4K/A CAM/A1.MXF', 'Sess/CAM 3/Sess CAM 3 01.mp4', 'AUDIO/CQ-MT001/01MIC1.WAV'];
  const two = path.join(TMP, 'two-days');
  put(two, day);
  put(path.join(two, 'DAY 2'), [...day, '4K/B CAM/B1.MXF', 'AUDIO/CQ-MT002/02MIC2.WAV']);
  const ts = scanFolder(two);
  assert.deepStrictEqual([ts.leftOut, ts.cameras, ts.atem, ts.takes, ts.files], [['DAY 2'], { 1: 1 }, { 3: 1 }, 1, 3]);
  assert.strictEqual(probeTakes(two).takes.length, 1);
  assert.deepStrictEqual(scanFolder(path.join(two, 'DAY 2')).cameras, { 1: 1, 2: 1 });
  const side = path.join(TMP, 'side-by-side');
  put(path.join(side, 'DAY 1'), day);
  put(path.join(side, 'DAY 2'), day);
  assert.deepStrictEqual([scanFolder(side).leftOut, scanFolder(side).takes], [[], 2]);
  const split = path.join(TMP, 'split');                       // cards and audio in one subfolder, the ATEM beside it
  put(split, ['Sess/CAM 6/Sess CAM 6 01.mp4', 'Cards/A CAM/A1.MXF', 'Cards/AUDIO/CQ-MT001/01MIC1.WAV']);
  assert.deepStrictEqual(scanFolder(split).leftOut, []);
  console.log('✓ scan: a subfolder that is a shoot of its own is left out, two days side by side are not');

  // ── a run through every phase, with a stand-in engine ──
  let prefs = { cutThrough: { runFolders: { ProjA: TMP } } };
  const runDir = path.join(TMP, 'run');
  fs.mkdirSync(runDir, { recursive: true });
  const f = { day: path.join(runDir, 'day.json'), words: path.join(runDir, 'words.json'), videos: path.join(runDir, 'videos.json') };
  const calls = [];
  let videos = [{ id: 'a', include: true, plan: { status: 'planned' } }, { id: 'b', include: true }, { id: 'c', include: false }];
  let batch = null;
  let estimate = 2.5;
  let refreshes = 0;
  const touch = (p) => { fs.writeFileSync(p, '{"punch":null}'); const t = new Date(Date.now() + calls.length * 1000); fs.utimesSync(p, t, t); };
  let project = 'ProjA';
  let restored = false;
  const snap = (extra = {}) => ({ files: f, steps: { prep: { status: 'done' }, transcribe: { status: 'done' }, plan: { status: 'done' } },
    videos: { videos, batch }, slateAngle: null, day: { audio_source: 'wav', mixer: { takes: [{ skips: [{}, {}] }, { error: 'no readable timecode', skips: [] }] } }, ...extra });
  const eng = {
    sanitizeLabel: (l) => String(l).replace(/[^A-Za-z0-9_-]/g, '_'),
    hasRunFolder: (p) => Boolean(prefs.cutThrough.runFolders[p]),
    saveHeadless: (label, it) => calls.push(['save', label, it.roles]),
    busy: () => null,
    holdProject: (on) => calls.push(['hold', on]),
    useProject: (p) => { project = p; },
    restoreProject: () => { restored = true; },
    select: (a) => calls.push(['select', a.source, a.mc === shoot]),
    snapshot: () => snap(),
    runPrep: async () => { calls.push(['prep']); touch(f.day); return snap(); },
    runTranscribe: async () => { calls.push(['transcribe']); touch(f.words); return snap(); },
    readSlate: async () => { throw new Error('no slate angle: not called'); },
    findVideos: async () => { calls.push(['videos']); touch(f.videos); return snap(); },
    // Plan as a batch: priced (draft), sent, then collected on the second check
    prepareBatch: async (a) => { calls.push(['plan', a.ids, a.delivery, a.direction]); batch = { status: 'draft', estimate, ids: a.ids }; return snap(); },
    submitBatch: async () => { calls.push(['submit']); batch = { ...batch, status: 'in_progress', id: `msgbatch_${calls.length}`, collected: false }; refreshes = 0; return snap(); },
    refreshBatch: async () => {
      calls.push(['refresh']);
      refreshes += 1;
      if (refreshes >= 2) {
        videos = videos.map((v) => (batch.ids.includes(v.id) ? { ...v, plan: { status: 'planned' } } : v));
        batch = { ...batch, status: 'ended', collected: true };
      }
      return snap();
    },
    cancel: () => calls.push(['cancel'])
  };
  let clock = 0;
  const sizes = [1, 2, 2, 2];   // the folder grows once, then holds still
  let sleeps = 0;
  const h = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {},
    now: () => clock, quietMin: 10,
    sleep: async () => { sleeps += 1; clock += 6 * 60 * 1000; if (sleeps === 1) fs.writeFileSync(path.join(shoot, 'CAM 1', 'A002.MXF'), Buffer.alloc(sizes[1])); } });

  assert.throws(() => h.add({ folder: shoot, project: 'ProjB' }), /run folder for ProjB/);
  assert.throws(() => h.add({ folder: path.join(TMP, 'nope'), project: 'ProjA' }), /shoot folder/);
  h.add({ folder: shoot, project: 'ProjA', roles: { 1: 'Camera 2', 2: 'Bad', x: 'Camera 1' }, delivery: 'free', direction: 'Keep the jokes' });
  assert.deepStrictEqual(prefs.cutThrough.headless.items[0].roles, { 1: 'Camera 2' });
  assert.throws(() => h.add({ folder: shoot, project: 'ProjA' }), /already in the list/);
  h.run();
  await h.whenIdle();
  const it = prefs.cutThrough.headless.items[0];
  assert.strictEqual(it.status, 'ready', it.error);
  assert.ok(sleeps >= 3, `waited for ingest to settle (${sleeps} checks)`);
  assert.deepStrictEqual(calls.filter((c) => ['prep', 'transcribe', 'videos', 'plan'].includes(c[0])).map((c) => c[0]), ['prep', 'transcribe', 'videos', 'plan']);
  assert.deepStrictEqual(calls.find((c) => c[0] === 'plan'), ['plan', ['b'], 'free', 'Keep the jokes']);   // only the unplanned, ticked one
  assert.ok(calls.some((c) => c[0] === 'submit') && calls.filter((c) => c[0] === 'refresh').length >= 2, 'sent as a batch, waited, collected');
  assert.ok(calls.every((c) => c[0] !== 'select' || (c[1] === 'folder' && c[2])));
  assert.deepStrictEqual(it.result.skips, 2);
  assert.deepStrictEqual(it.result.noLtc, 1);
  assert.strictEqual(it.result.planned, 2);
  assert.ok(restored, 'project handed back');
  assert.deepStrictEqual(calls.filter((c) => c[0] === 'hold').map((c) => c[1]), [true, false]);
  console.log('✓ run: waits for ingest, Prep → Transcribe → Videos → Plan as a batch (unplanned only), project handed back');

  // ── run again: everything is fresh, nothing reruns; a failure marks the run and stops it ──
  calls.length = 0;
  h.run();
  await h.whenIdle();
  assert.strictEqual(prefs.cutThrough.headless.items[0].status, 'ready');
  assert.ok(!calls.some((c) => ['prep', 'transcribe', 'videos', 'plan'].includes(c[0])), JSON.stringify(calls));
  // a planned shoot whose day file predates the punch-in angle: Prep again, the transcript kept, videos + plans again
  fs.writeFileSync(f.day, '{}');
  calls.length = 0;
  h.run();
  await h.whenIdle();
  assert.deepStrictEqual(calls.filter((c) => ['prep', 'transcribe', 'videos'].includes(c[0])).map((c) => c[0]), ['prep', 'videos'], JSON.stringify(calls));
  console.log('✓ run again: a day file from before the punch-in is made again, transcript kept');
  // Start over on one ready shoot: it starts over from Prep, the transcript kept
  calls.length = 0;
  h.run({ label: prefs.cutThrough.headless.items[0].label, restart: true });
  await h.whenIdle();
  assert.deepStrictEqual(calls.filter((c) => ['prep', 'transcribe', 'videos'].includes(c[0])).map((c) => c[0]), ['prep', 'videos'], JSON.stringify(calls));
  assert.ok(!prefs.cutThrough.headless.items[0].force, 'force cleared');
  console.log('✓ run again on one ready shoot: from Prep, transcript kept');
  fs.rmSync(f.day);
  eng.runPrep = async () => snap({ steps: { prep: { status: 'failed', error: 'No timecoded camera clips' } } });
  prefs.cutThrough.headless.items[0].status = 'queued';
  const h2 = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {}, now: () => clock, sleep: async () => {} });
  h2.run({ label: prefs.cutThrough.headless.items[0].label, restart: true });      // its day file was deleted on purpose
  await h2.whenIdle();
  const it2 = prefs.cutThrough.headless.items[0];
  assert.strictEqual(it2.status, 'failed');
  assert.strictEqual(it2.phase, 'prep');
  assert.strictEqual(it2.error, 'No timecoded camera clips');
  console.log('✓ rerun: finished steps skipped; a failed Prep marks the run failed');

  // ── footage already in: Start now skips the wait ──
  prefs.cutThrough.headless.items = [];
  let waited = 0;
  eng.runPrep = async () => { touch(f.day); return snap(); };
  fs.rmSync(f.day, { force: true });
  const h3 = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {},
    now: () => clock, sleep: async () => { waited += 1; clock += 60 * 1000; } });
  h3.add({ folder: shoot, project: 'ProjA', label: 'Now', waitForIngest: false });
  h3.run();
  await h3.whenIdle();
  assert.strictEqual(prefs.cutThrough.headless.items[0].status, 'ready', prefs.cutThrough.headless.items[0].error);
  assert.strictEqual(waited, 0, 'no wait for a folder whose footage is already in');
  console.log('✓ start now: a folder already full of footage runs without the 10-min wait');

  // ── the slate can't be read: the run stops at Videos (rename-by-hand is worse); no-code videos and Prep's notes are notes ──
  prefs.cutThrough.headless.items = [];
  fs.rmSync(f.day, { force: true });
  fs.rmSync(f.videos, { force: true });
  let lposUp = false;
  eng.runPrep = async () => { touch(f.day); return snap({ day: { audio_source: 'wav', mixer: { takes: [] }, notes: ['ATEM clock 29 frame(s) ahead of the TC-1s: corrected'] } }); };
  eng.findVideos = async () => {
    if (!lposUp) throw new Error('LPOS not connected');
    touch(f.videos);
    videos = [{ id: 'v01', code: 'J0301', include: true, plan: { status: 'planned' } }, { id: 'v02', code: null, include: true, plan: { status: 'planned' } },
      { id: 'v03', code: null, include: true, plan: { status: 'planned' } }];
    return snap();
  };
  const h4 = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {}, now: () => clock, sleep: async () => {} });
  h4.add({ folder: shoot, project: 'ProjA', label: 'NoLpos', waitForIngest: false });
  h4.run();
  await h4.whenIdle();
  let it4 = prefs.cutThrough.headless.items[0];
  assert.strictEqual(it4.status, 'failed');
  assert.strictEqual(it4.phase, 'videos');
  assert.ok(/connect LPOS/.test(it4.error), it4.error);
  lposUp = true;
  h4.run();
  await h4.whenIdle();
  it4 = prefs.cutThrough.headless.items[0];
  assert.strictEqual(it4.status, 'ready', it4.error);
  assert.strictEqual(it4.result.noCode, 2);
  assert.ok(it4.result.notes.some((n) => /2 recordings with no slate code: named no-code_1/.test(n)), JSON.stringify(it4.result.notes));
  console.log('✓ slate unreadable: the run stops at Videos and picks up there; no-code videos are notes');

  // ── two slate sources: LPOS fails → named from the Camera 6 read; Camera 6 fails → LPOS; both → stop ──
  const realSnapshot = eng.snapshot;
  eng.snapshot = () => snap({ slateAngle: 'Camera 6' });
  const coded = () => { touch(f.videos); videos = [{ id: 'v01', code: 'J0301', include: true, plan: { status: 'planned' } }]; return snap({ slateAngle: 'Camera 6' }); };
  const slateCase = async (label, readSlate, findVideos) => {
    prefs.cutThrough.headless.items = [];
    fs.rmSync(f.videos, { force: true });
    eng.readSlate = readSlate;
    eng.findVideos = findVideos;
    const hs = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {}, now: () => clock, sleep: async () => {} });
    hs.add({ folder: shoot, project: 'ProjA', label, waitForIngest: false });
    hs.run();
    await hs.whenIdle();
    return prefs.cutThrough.headless.items[0];
  };
  let sl = await slateCase('NoLposPic', async () => { throw new Error('Slate read, but Find videos failed: LPOS not connected'); },
    async (a = {}) => { if (!a.noSlate) throw new Error('LPOS not connected'); return coded(); });
  assert.strictEqual(sl.status, 'ready', sl.error);
  assert.ok(sl.result.notes.some((n) => /named from the Camera 6 read/.test(n)), JSON.stringify(sl.result.notes));
  sl = await slateCase('NoLposNoCodes', async () => { throw new Error('Slate read, but Find videos failed: LPOS not connected'); },
    async () => { touch(f.videos); videos = [{ id: 'v01', code: null, include: true }]; return snap({ slateAngle: 'Camera 6' }); });
  assert.strictEqual(sl.status, 'failed');
  assert.ok(/Camera 6 read found no codes/.test(sl.error), sl.error);
  sl = await slateCase('NoPic', async () => { throw new Error('No clips found for Camera 6 (run Prep again)'); }, async () => coded());
  assert.strictEqual(sl.status, 'ready', sl.error);
  assert.ok(sl.result.notes.some((n) => /named from the LPOS slate log/.test(n)), JSON.stringify(sl.result.notes));
  sl = await slateCase('Neither', async () => { throw new Error('No clips found for Camera 6'); }, async () => { throw new Error('LPOS not connected'); });
  assert.strictEqual(sl.status, 'failed');
  assert.ok(/Camera 6: .*LPOS: LPOS not connected/.test(sl.error), sl.error);
  eng.snapshot = realSnapshot;
  console.log('✓ slate: either LPOS or the Camera 6 read names the videos; the run stops only when both fail');

  // ── Plan over $6: the run waits for an OK (other shoots carry on); Approve sends it ──
  prefs.cutThrough.headless.items = [];
  fs.rmSync(f.videos, { force: true });
  videos = [{ id: 'v01', code: 'J0301', include: true }, { id: 'v02', code: 'J0302', include: true }];
  eng.findVideos = async () => { touch(f.videos); return snap(); };
  batch = null;
  estimate = 8.4;
  calls.length = 0;
  let ended = null;
  const h5 = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {}, now: () => clock,
    sleep: async () => {}, onEnded: (r) => { ended = r; } });
  h5.add({ folder: shoot, project: 'ProjA', label: 'Big', waitForIngest: false });
  h5.run();
  await h5.whenIdle();
  let it5 = prefs.cutThrough.headless.items[0];
  assert.strictEqual(it5.status, 'approve', it5.error);
  assert.ok(/\$8\.40/.test(it5.error), it5.error);
  assert.ok(!calls.some((c) => c[0] === 'submit'), 'nothing sent before the OK');
  assert.deepStrictEqual(ended.approve, [{ label: 'Big', estimate: 8.4 }]);
  h5.run();                                       // Run again alone doesn't send it
  await h5.whenIdle();
  assert.strictEqual(prefs.cutThrough.headless.items[0].status, 'approve');
  h5.approve({ label: 'Big' });
  await h5.whenIdle();
  it5 = prefs.cutThrough.headless.items[0];
  assert.strictEqual(it5.status, 'ready', it5.error);
  assert.strictEqual(calls.filter((c) => c[0] === 'submit').length, 1);
  assert.strictEqual(it5.result.planned, 2);
  console.log('✓ over $6: the run waits for an OK, Approve sends the batch and collects it');

  // ── from card ingest: waits for the copy (not 10 quiet minutes), and a shoot added mid-run joins it ──
  prefs.cutThrough.headless.items = [];
  fs.rmSync(f.day, { force: true });
  fs.rmSync(f.videos, { force: true });
  videos = [{ id: 'v01', code: 'J0301', include: true }];
  batch = null;
  estimate = 1;
  let ingest = 'running';
  let checks = 0;
  eng.ingestState = () => ingest;
  const shoot2 = path.join(TMP, 'shoot2');
  fs.mkdirSync(shoot2, { recursive: true });
  fs.writeFileSync(path.join(shoot2, 'A001.MXF'), Buffer.alloc(3));
  let h6;
  h6 = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {}, now: () => clock,
    sleep: async () => {
      checks += 1;
      if (checks === 2) h6.add({ folder: shoot2, project: 'ProjA', label: 'Second', waitForIngest: false });   // a second shoot mid-run
      if (checks === 3) ingest = 'done';
    } });
  h6.add({ folder: shoot, project: 'ProjA', label: 'FromCards', waitForCards: true });
  h6.run();
  await h6.whenIdle();
  const [c1, c2] = prefs.cutThrough.headless.items;
  assert.strictEqual(c1.status, 'ready', c1.error);
  assert.ok(checks >= 3, 'waited while the cards copied');
  assert.strictEqual(c2.label, 'Second');
  assert.strictEqual(c2.status, 'ready', c2.error);
  ingest = 'canceled';
  prefs.cutThrough.headless.items = [];
  fs.rmSync(f.day, { force: true });
  const h7 = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {}, now: () => clock, sleep: async () => {} });
  h7.add({ folder: shoot, project: 'ProjA', label: 'Canceled', waitForCards: true });
  h7.run();
  await h7.whenIdle();
  assert.strictEqual(prefs.cutThrough.headless.items[0].status, 'failed');
  assert.ok(/canceled/.test(prefs.cutThrough.headless.items[0].error));
  console.log('✓ from card ingest: waits for the copy, a shoot added mid-run joins, a canceled ingest stops it');

  // ── Build all marks each shoot; it survives a reload ──
  prefs.cutThrough.headless.items = [];
  const h8 = createHeadless({ eng, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {}, now: () => clock, sleep: async () => {} });
  h8.add({ folder: shoot, project: 'ProjA', label: 'B1', waitForIngest: false });
  h8.add({ folder: shoot2, project: 'ProjA', label: 'B2', waitForIngest: false });
  h8.markBuilt('B1', { ok: true, error: null, videos: 1 });
  h8.markBuilt('B2', { ok: false, error: 'Resolve not connected', videos: 1 });
  const reread = createHeadless({ eng, getPrefs: () => prefs, setPrefs: () => {}, emit: () => {}, now: () => clock, sleep: async () => {} });
  const built = Object.fromEntries(reread.state().items.map((x) => [x.label, [x.built.ok, x.built.error]]));
  assert.deepStrictEqual(built, { B1: [true, null], B2: [false, 'Resolve not connected'] });
  console.log('✓ build all: built / failed kept per shoot');

  // ── Done: Run passes a finished shoot by; Run again brings it back; a shoot can join a run that's going ──
  {
    prefs.cutThrough.headless.items = [];
    const ran = [];
    let gate = null;
    const h9 = createHeadless({ eng: { ...eng, select: (a) => { ran.push(a.label); } }, getPrefs: () => prefs, setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {},
      now: () => (clock += 1), sleep: () => (gate ? gate.promise : Promise.resolve()) });
    const only = (l) => prefs.cutThrough.headless.items.find((x) => x.label === l);
    h9.add({ folder: shoot, project: 'ProjA', label: 'D1', waitForIngest: false });
    h9.add({ folder: shoot, project: 'ProjA', label: 'D2', waitForIngest: false });
    h9.finish({ label: 'D1', project: 'ProjA' });
    h9.run(); await h9.whenIdle();
    assert.ok(!ran.includes('D1') && ran.includes('D2'), 'a finished shoot is not run, and a queued one does not hold the run open');
    assert.ok(only('D1').finishedAt && only('D1').status === 'queued');
    h9.run({ label: 'D1' }); await h9.whenIdle();
    assert.ok(ran.includes('D1') && !only('D1').finishedAt, 'Run again brings it back');
    // a run waiting on ingest; D1 joins it
    let open = null;
    gate = { promise: new Promise((r) => { open = r; }) };
    h9.add({ folder: shoot, project: 'ProjA', label: 'D3' });
    ran.length = 0;
    h9.run({ label: 'D3' });
    const p = h9.whenIdle();
    for (let k = 0; k < 50 && only('D3').status === 'queued'; k += 1) await Promise.resolve();
    assert.throws(() => h9.remove({ label: 'D3', project: 'ProjA' }), /in the background run/);
    h9.add({ folder: shoot, project: 'ProjA', label: 'D4', waitForIngest: false });
    h9.remove({ label: 'D4', project: 'ProjA' });                        // queued, not started: can go
    h9.run({ label: 'D1' });
    assert.strictEqual(only('D1').status, 'queued');
    h9.remove({ label: 'D2', project: 'ProjA' });
    assert.ok(!only('D2'));
    const g = gate; gate = null; open(); clock += 60 * 60 * 1000; void g;
    await p;
    assert.ok(!ran.includes('D4'));
    assert.ok(ran.includes('D1'), 'D1 ran in the run that was going');
    console.log('✓ done: passed by, brought back; remove and run again beside a run');
  }

  // ── Continue: the run files went missing while a batch was out (folder archived), then came back ──
  {
    prefs.cutThrough.headless.items = [];
    for (const p of [f.day, f.words, f.videos]) touch(p);
    fs.writeFileSync(f.day, '{"punch":null}');
    for (const [k, p] of [f.day, f.words, f.videos].entries()) fs.utimesSync(p, 1000 + k, 1000 + k);
    let folder = true;
    batch = { status: 'in_progress', id: 'msgbatch_paid', collected: false, estimate, ids: ['a', 'b'] }; refreshes = 5;
    const h10 = createHeadless({ eng: { ...eng, hasRunFolder: () => folder, runDirOf: () => '/runs/E1' }, getPrefs: () => prefs,
      setPrefs: (p) => { prefs = { ...prefs, ...p }; }, emit: () => {}, now: () => clock, sleep: async () => {} });
    h10.add({ folder: shoot, project: 'ProjA', label: 'E1', waitForIngest: false });
    const one = () => prefs.cutThrough.headless.items[0];
    one().done = { wait: true, prep: true, transcribe: true, videos: true };
    calls.length = 0;
    folder = false;
    h10.run({ label: 'E1' }); await h10.whenIdle();
    assert.strictEqual(one().status, 'failed');
    assert.ok(/Run folder not found: \/runs\/E1/.test(one().error), one().error);
    folder = true;
    fs.renameSync(f.day, `${f.day}.away`);
    h10.run({ label: 'E1' }); await h10.whenIdle();
    assert.ok(/run files aren't in/.test(one().error), one().error);
    assert.ok(!calls.some((c) => ['prep', 'transcribe', 'videos', 'submit'].includes(c[0])), 'nothing started over');
    fs.renameSync(`${f.day}.away`, f.day);
    h10.run({ label: 'E1' }); await h10.whenIdle();
    assert.strictEqual(one().status, 'ready', one().error);
    assert.ok(!calls.some((c) => ['prep', 'transcribe', 'videos', 'submit'].includes(c[0])) && calls.some((c) => c[0] === 'refresh'), 'the paid batch is collected, nothing is redone');
    console.log('✓ continue: missing run files stop it; once back, the sent batch is collected and nothing is redone');
  }

  fs.rmSync(TMP, { recursive: true, force: true });
  console.log('all passed');
})().catch((err) => { console.error(err); process.exit(1); });
