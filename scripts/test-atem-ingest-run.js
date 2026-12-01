'use strict';
// ATEM ingest run held in main: progress builds up with no window listening, the
// import runs once after a clean finish, cancel/dismiss behave. Offline:
// node scripts/test-atem-ingest-run.js
const assert = require('assert');
const { createAtemIngestRun } = require('../electron/workers/atem_ingest_run');

const sessions = [{ name: 'S1', ftpVideoPath: '/d/S1/Video ISO Files', fileCount: 3,
  files: [{ name: 'S1 CAM 1 01.mp4', size: 100 }, { name: 'S1 CAM 2 01.mp4', size: 200 }, { name: 'S1 CAM 3 01.mp4', size: 50 }] }];

/** Fake FTP: emits events for every file; the 3rd fails, the 2nd is already on disk. */
function fakeIngest({ gate } = {}) {
  return async (host, port, ss, dest, logIds, onProgress, token) => {
    for (const s of ss) for (const [i, f] of s.files.entries()) {
      if (gate) await gate();
      if (token.canceled) return { ok: false, error: 'canceled' };
      const camInfo = { camNumber: i + 1, takeNumber: 1 };
      onProgress({ type: 'file-start', session: s.name, file: f.name, size: f.size, camInfo, logId: logIds[s.name] });
      onProgress({ type: 'file-bytes', bytes: f.size, bytesTotal: f.size });
      const destPath = `${dest}/${s.name}/CAM ${i + 1}/${f.name}`;
      if (i === 0) onProgress({ type: 'file-done', session: s.name, file: f.name, destPath, camInfo, size: f.size, logId: logIds[s.name] });
      else if (i === 1) onProgress({ type: 'file-skipped', session: s.name, file: f.name, destPath, camInfo, logId: logIds[s.name] });
      else onProgress({ type: 'file-error', session: s.name, file: f.name, error: 'boom', logId: logIds[s.name] });
    }
    return { ok: true };
  };
}

const tick = () => new Promise(r => setTimeout(r, 5));

(async () => {
  // 1. Clean run → report, then one import of done + skipped clips into the Start project.
  {
    const sent = [];
    let finished = null;
    const calls = [];
    const r = createAtemIngestRun({
      broadcast: (ch, snap) => sent.push([ch, snap]),
      ingestSessions: fakeIngest(),
      callResolve: async (p) => { calls.push(p); return { ok: true, data: { imported: p.files.length, failed: 0 } }; },
      onRunFinished: (snap) => { finished = snap; },
    });
    const res = r.start({ host: 'h', sessions, destination: '/out', importOpts: { wanted: true, bin: 'FOOTAGE / ATEM', target: 'Proj A' } });
    assert.ok(res.ok);
    assert.strictEqual(r.start({ host: 'h', sessions, destination: '/out' }).ok, false, 'second start refused while running');
    await tick();
    const snap = r.snapshot();
    assert.strictEqual(snap.state, 'done');
    assert.strictEqual(snap.filesDone, 3);
    assert.strictEqual(snap.bytesFinished, 350);
    assert.deepStrictEqual(snap.items.map(i => i.state), ['done', 'skipped', 'error']);
    assert.ok(finished && finished.state === 'done');
    assert.ok(sent.some(([ch]) => ch === 'atem-ingest:update'));
    await r.runImport();
    await r.runImport();   // only once
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].expect_project, 'Proj A');
    assert.strictEqual(calls[0].files.length, 2);
    assert.strictEqual(r.snapshot().import.state, 'done');
    assert.strictEqual(r.snapshot().import.imported, 2);
    r.dismiss();
    assert.strictEqual(r.snapshot(), null);
    assert.deepStrictEqual(sent[sent.length - 1], ['atem-ingest:update', null]);
  }
  // 2. Cancel mid-run → canceled, no import.
  {
    let release;
    const gate = () => new Promise(r => { release = r; });
    const calls = [];
    const r = createAtemIngestRun({ broadcast: () => {}, ingestSessions: fakeIngest({ gate }), callResolve: async (p) => { calls.push(p); return { ok: true }; } });
    r.start({ host: 'h', sessions, destination: '/out', importOpts: { wanted: true } });
    await tick();
    assert.strictEqual(r.snapshot().state, 'running');
    assert.strictEqual(r.dismiss().ok, true);
    assert.ok(r.snapshot(), 'dismiss ignored while running');
    r.cancel();
    release();
    await tick();
    assert.strictEqual(r.snapshot().state, 'canceled');
    await r.runImport();
    assert.strictEqual(calls.length, 0);
  }
  // 3. Import refused by the helper → error state, kept for the report.
  {
    const r = createAtemIngestRun({ broadcast: () => {}, ingestSessions: fakeIngest(), callResolve: async () => { throw { ok: false, error: { message: 'wrong project' } }; } });
    r.start({ host: 'h', sessions, destination: '/out', importOpts: { wanted: true, target: 'X' } });
    await tick();
    await r.runImport();
    assert.strictEqual(r.snapshot().import.state, 'error');
    assert.strictEqual(r.snapshot().import.error, 'wrong project');
  }
  // 4. Pause/resume: snapshot flags, paused time kept out of the rate; cancel clears pause.
  {
    let release;
    const gate = () => new Promise(r => { release = r; });
    const r = createAtemIngestRun({ broadcast: () => {}, ingestSessions: fakeIngest({ gate }), callResolve: async () => ({ ok: true }) });
    r.start({ host: 'h', sessions, destination: '/out' });
    await tick();
    assert.strictEqual(r.pause().ok, true);
    assert.strictEqual(r.pause().ok, false, 'already paused');
    assert.strictEqual(r.snapshot().paused, true);
    await new Promise(res => setTimeout(res, 30));
    assert.strictEqual(r.resume().ok, true);
    assert.ok(r.snapshot().pausedMs >= 25 && !r.snapshot().paused);
    r.pause();
    r.cancel();
    assert.strictEqual(r.snapshot().paused, true, 'pause flag kept until the run ends');
    release();
    await tick();
    assert.strictEqual(r.snapshot().state, 'canceled');
    assert.strictEqual(r.snapshot().paused, false);
  }
  console.log('atem ingest run: ok');
})().catch((err) => { console.error(err); process.exit(1); });
