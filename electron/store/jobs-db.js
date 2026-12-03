'use strict';

/**
 * JobsDb — SQLite store for result runs and per-item review state.
 *
 * Uses node:sqlite's DatabaseSync (available in Node 22+, included in Electron 42).
 * No native compilation — same pattern as lpos-dashboard.
 *
 * Tables:
 *   result_runs   — one row per named result set (e.g. a spellcheck run)
 *   result_items  — one row per reviewable item (e.g. one misspelled word)
 */

const { DatabaseSync } = require('node:sqlite');
const crypto = require('node:crypto');
const path = require('node:path');

/** Events kept waiting for LPOS at most; the oldest are dropped beyond this. */
const OUTBOX_MAX = 5000;

/** "61.2 GB" (or MB under 1 GB). */
function gb(bytes) {
  const n = Number(bytes) || 0;
  return n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`;
}

/** Display name for an export's files: "J104_v3.mov", or "J104_v3.mov +2 more". */
function exportLabel(jobs) {
  const list = Array.isArray(jobs) ? jobs : [];
  const nameOf = (j) => {
    if (!j) return '';
    if (j.outputPath) return path.basename(String(j.outputPath).replace(/\\/g, '/'));
    return j.OutputFilename || j.name || j.CustomName || j.TimelineName || j.RenderJobName || '';
  };
  const first = nameOf(list[0]) || 'render';
  return list.length > 1 ? `${first} +${list.length - 1} more` : first;
}

class JobsDb {
  constructor(dbPath) {
    this.db = new DatabaseSync(dbPath);
    this._migrate();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS result_runs (
        job_id     TEXT PRIMARY KEY,
        item_type  TEXT NOT NULL,
        label      TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
    `);

    // 2026-05-27 — capture the Resolve project + timeline at enqueue time so
    // we can refuse to apply a saved resolution against a different project.
    // ALTER TABLE ADD COLUMN is idempotent-guarded via PRAGMA table_info.
    const cols = new Set(
      this.db.prepare(`PRAGMA table_info(result_runs)`).all().map(r => r.name)
    );
    if (!cols.has('project_name')) {
      this.db.exec(`ALTER TABLE result_runs ADD COLUMN project_name TEXT`);
    }
    if (!cols.has('timeline_name')) {
      this.db.exec(`ALTER TABLE result_runs ADD COLUMN timeline_name TEXT`);
    }

    this.db.exec(`

      CREATE TABLE IF NOT EXISTS result_items (
        id               INTEGER PRIMARY KEY AUTOINCREMENT,
        job_id           TEXT NOT NULL,
        item_key         TEXT NOT NULL,
        item_type        TEXT NOT NULL,
        item_data_json   TEXT,
        state            TEXT NOT NULL DEFAULT 'pending',
        resolution_json  TEXT,
        resolved_at      INTEGER,
        UNIQUE(job_id, item_key)
      );

      CREATE INDEX IF NOT EXISTS idx_result_items_job_id ON result_items(job_id);

      CREATE TABLE IF NOT EXISTS atem_ingest_log (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session     TEXT    NOT NULL,
        ftp_host    TEXT    NOT NULL,
        dest        TEXT    NOT NULL,
        file_count  INTEGER NOT NULL DEFAULT 0,
        files_done  INTEGER NOT NULL DEFAULT 0,
        state       TEXT    NOT NULL DEFAULT 'running',
        started_at  INTEGER NOT NULL,
        finished_at INTEGER,
        error       TEXT
      );

      CREATE TABLE IF NOT EXISTS atem_ingest_files (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        log_id      INTEGER NOT NULL,
        session     TEXT    NOT NULL,
        filename    TEXT    NOT NULL,
        dest_path   TEXT    NOT NULL DEFAULT '',
        cam_number  INTEGER,
        take_number INTEGER,
        size_bytes  INTEGER NOT NULL DEFAULT 0,
        state       TEXT    NOT NULL DEFAULT 'pending',
        error       TEXT,
        UNIQUE(log_id, filename)
      );

      CREATE INDEX IF NOT EXISTS idx_atem_log_session ON atem_ingest_log(session);

      -- Camera card ingest (2026-11-10). card_ingest_files is the ledger: one
      -- row per file copied off a card, keyed by content (size + sample hash),
      -- never by card or camera. card_ingest_runs keeps each run's report.
      CREATE TABLE IF NOT EXISTS card_ingest_runs (
        id          TEXT    PRIMARY KEY,
        state       TEXT    NOT NULL DEFAULT 'running',
        started_at  INTEGER NOT NULL,
        finished_at INTEGER,
        report_json TEXT
      );

      CREATE TABLE IF NOT EXISTS card_ingest_files (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id        TEXT    NOT NULL,
        card_label    TEXT,
        original_name TEXT    NOT NULL,
        src_rel_path  TEXT,
        dest_name     TEXT    NOT NULL,
        dest_path     TEXT    NOT NULL,
        size_bytes    INTEGER NOT NULL,
        sample_hash   TEXT    NOT NULL,
        full_hash     TEXT,
        ingested_at   INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_card_ingest_files_key ON card_ingest_files(size_bytes, sample_hash);

      CREATE TABLE IF NOT EXISTS export_runs (
        export_id    TEXT    PRIMARY KEY,
        target_dir   TEXT,
        project_id   TEXT,
        project_name TEXT,
        job_count    INTEGER NOT NULL DEFAULT 0,
        jobs_done    INTEGER NOT NULL DEFAULT 0,
        percent      INTEGER NOT NULL DEFAULT 0,
        state        TEXT    NOT NULL DEFAULT 'rendering',
        jobs_json    TEXT,
        started_at   INTEGER NOT NULL,
        finished_at  INTEGER,
        error        TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_export_runs_started ON export_runs(started_at);

      -- Editing dashboard (LPOS /editing): events waiting to be sent to
      -- POST /api/ep/events. Written where the state change is saved, sent
      -- by the heartbeat, deleted once LPOS confirms them.
      CREATE TABLE IF NOT EXISTS ep_outbox (
        id         TEXT    PRIMARY KEY,
        created_at INTEGER NOT NULL,
        body       TEXT    NOT NULL
      );
    `);

    // 2026-06-03 — Phase 3.5 orphan-export reconciliation.
    //   source              — 'editpanel' (queued via overlay) | 'reconciled'
    //                         (caught from Resolve's queue) | 'filesystem' (future)
    //   output_paths_json   — concrete on-disk file paths captured at render
    //                         completion. Drives the Exports UI "Local" link.
    //   lpos_delivery_json  — { project_id, project_name, file_ids, uploaded_at }
    //                         once upload finishes. Powers the LPOS deep-link.
    // Idempotent ALTER guard via PRAGMA table_info, same pattern as result_runs.
    const exportCols = new Set(
      this.db.prepare(`PRAGMA table_info(export_runs)`).all().map(r => r.name)
    );
    if (!exportCols.has('source')) {
      this.db.exec(`ALTER TABLE export_runs ADD COLUMN source TEXT NOT NULL DEFAULT 'editpanel'`);
    }
    if (!exportCols.has('output_paths_json')) {
      this.db.exec(`ALTER TABLE export_runs ADD COLUMN output_paths_json TEXT`);
    }
    if (!exportCols.has('lpos_delivery_json')) {
      this.db.exec(`ALTER TABLE export_runs ADD COLUMN lpos_delivery_json TEXT`);
    }

    // 2026-06-03 — "Dismiss from job queue" model. JobPanel is the transient
    // monitor; ExportsPanel on /deliver is the concrete record. Clicking the X
    // on JobPanel sets this flag to 1 so the row disappears from JobPanel
    // (export:recent filters on it) but stays visible in ExportsPanel (which
    // queries everything regardless). 0 = visible in JobPanel; 1 = hidden.
    if (!exportCols.has('hidden_from_jobpanel')) {
      this.db.exec(`ALTER TABLE export_runs ADD COLUMN hidden_from_jobpanel INTEGER NOT NULL DEFAULT 0`);
    }

    // One-shot migration of any rows that landed in the short-lived
    // 'user_dismissed' state from 1.1.6. Convert them to "complete_unassigned
    // + hidden_from_jobpanel" — closest match for the intent (orphan, hidden
    // from JobPanel, still listed in ExportsPanel). Safe to run repeatedly:
    // hits zero rows after the first run.
    try {
      this.db.exec(
        `UPDATE export_runs
         SET state = 'complete_unassigned', hidden_from_jobpanel = 1
         WHERE state = 'user_dismissed'`
      );
    } catch (_) { /* non-fatal */ }

    // 2026-06-29 — retire the `dismissed_in_resolve` state. When an editor
    // pulls a render from Resolve's queue before it finishes, EditPanel now
    // simply forgets it (the reconciler hard-DELETEs the orphan row) instead
    // of keeping a tombstone. Clear out any tombstones left by older builds so
    // they stop showing in ExportsPanel. Safe to run repeatedly — zero rows
    // after the first pass.
    try {
      this.db.exec(`DELETE FROM export_runs WHERE state = 'dismissed_in_resolve'`);
    } catch (_) { /* non-fatal */ }

    // 2026-06-30 — make pre-1.2.23 upload-off exports pushable. Before 1.2.23 an
    // EditPanel export rendered with "Upload to LPOS" left off finalized as
    // state='completed' with no project and no lpos_delivery — a dead zone in
    // the Exports tab: not 'complete_unassigned' (so the Unassigned filter and
    // its "Push to LPOS" button skipped it) and no lpos_delivery (so the
    // Delivered filter skipped it too). It showed only under "All", mislabeled
    // "Delivered", with no push action. Flip those stranded rows to
    // 'complete_unassigned' so they flow through the same assign-and-push
    // pipeline new upload-off exports now use (see finalizeExport in main.js).
    // Tightly scoped — editpanel-sourced, completed, never assigned, never
    // delivered, with real output files recorded (push-to-lpos requires them).
    // This precisely targets the upload-off path; project-bound or delivered
    // rows are untouched. Safe to run repeatedly — zero rows after first pass.
    try {
      this.db.exec(
        `UPDATE export_runs
            SET state = 'complete_unassigned'
          WHERE state = 'completed'
            AND source = 'editpanel'
            AND project_id IS NULL
            AND lpos_delivery_json IS NULL
            AND output_paths_json IS NOT NULL
            AND output_paths_json != '[]'`
      );
    } catch (_) { /* non-fatal */ }

    // 2026-06-30 (b) — split combined multi-file unassigned exports into one
    // row per file so each can be pushed to a SEPARATE LPOS project. A single
    // export_run pushes all its output files to one project, so a multi-file
    // batch can't fan out. New exports split at finalize (main.js); this
    // back-fills rows that already landed combined (incl. the ones the re-label
    // migration above just surfaced). Per-file rows reuse 'orphan_'-free child
    // ids '<batch>__f<i>', carry their single output path + matching job (so the
    // timeline tether survives into push renderMeta), and the combined row is
    // deleted. Scoped to unassigned + editpanel + >1 output; idempotent (zero
    // multi-file matches after the first pass). Wrapped per-row in a txn so a
    // malformed row can't leave a half-split state.
    try {
      const combined = this.db.prepare(
        `SELECT export_id, target_dir, jobs_json, output_paths_json, started_at, finished_at
           FROM export_runs
          WHERE state = 'complete_unassigned'
            AND source = 'editpanel'
            AND output_paths_json IS NOT NULL`
      ).all();
      const insertChild = this.db.prepare(
        `INSERT OR IGNORE INTO export_runs
           (export_id, target_dir, project_id, project_name, job_count, jobs_done,
            percent, state, jobs_json, started_at, finished_at, source, output_paths_json)
         VALUES (?, ?, NULL, NULL, 1, 1, 100, 'complete_unassigned', ?, ?, ?, 'editpanel', ?)`
      );
      const deleteBatch = this.db.prepare(`DELETE FROM export_runs WHERE export_id = ?`);
      const splitRow = this.db.transaction((row) => {
        let outs = [];
        let jobs = [];
        try { outs = JSON.parse(row.output_paths_json || '[]'); } catch (_) { outs = []; }
        try { jobs = JSON.parse(row.jobs_json || '[]'); } catch (_) { jobs = []; }
        if (!Array.isArray(outs) || outs.length <= 1) return;
        outs.forEach((outPath, i) => {
          // Index-map file → job (all-completed exports align by index); fall
          // back to the first job, then to an empty job, so a missing entry
          // never aborts the split.
          const job = (Array.isArray(jobs) ? (jobs[i] || jobs[0]) : null) || {};
          insertChild.run(
            `${row.export_id}__f${i}`,
            row.target_dir || null,
            JSON.stringify([job]),
            row.started_at,
            row.finished_at || null,
            JSON.stringify([outPath])
          );
        });
        deleteBatch.run(row.export_id);
      });
      for (const row of combined) splitRow(row);
    } catch (_) { /* non-fatal */ }
  }

  /**
   * Initialise a result run and bulk-insert pending items.
   * Items that already exist (same job_id + item_key) are left untouched,
   * so re-running after a partial completion resumes cleanly.
   */
  initRun(jobId, itemType, label, items, scope = {}) {
    const upsertRun = this.db.prepare(
      `INSERT OR IGNORE INTO result_runs (job_id, item_type, label, created_at, project_name, timeline_name)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    upsertRun.run(
      jobId,
      itemType,
      label || itemType,
      Date.now(),
      scope.projectName || null,
      scope.timelineName || null
    );

    const insertItem = this.db.prepare(
      `INSERT OR IGNORE INTO result_items (job_id, item_key, item_type, item_data_json, state)
       VALUES (?, ?, ?, ?, 'pending')`
    );
    for (const item of items) {
      insertItem.run(jobId, item.key, itemType, JSON.stringify(item.data ?? null));
    }
    return { ok: true };
  }

  /**
   * List recent runs with item counts, sorted newest-first.
   */
  listRuns(limit = 20) {
    const stmt = this.db.prepare(`
      SELECT
        r.job_id,
        r.item_type,
        r.label,
        r.created_at,
        r.project_name,
        r.timeline_name,
        COUNT(i.id)                                      AS total,
        SUM(CASE WHEN i.state = 'resolved' THEN 1 ELSE 0 END) AS resolved,
        SUM(CASE WHEN i.state = 'skipped'  THEN 1 ELSE 0 END) AS skipped,
        SUM(CASE WHEN i.state = 'pending'  THEN 1 ELSE 0 END) AS pending
      FROM result_runs r
      LEFT JOIN result_items i ON i.job_id = r.job_id
      GROUP BY r.job_id
      ORDER BY r.created_at DESC
      LIMIT ?
    `);
    const runs = stmt.all(limit);
    // Pull Comments runs: how many of the comments you can Mark done are done.
    const itemsStmt = this.db.prepare(
      `SELECT item_data_json FROM result_items WHERE job_id = ? AND item_key != '__summary__'`
    );
    for (const run of runs) {
      if (run.item_type !== 'comment_pull') continue;
      let total = 0;
      let done = 0;
      for (const row of itemsStmt.all(run.job_id)) {
        let data;
        try { data = row.item_data_json ? JSON.parse(row.item_data_json) : null; } catch { data = null; }
        if (!data) continue;
        const completed = data.completed || {};
        // Same rule as the report's Mark done button: placed/kept with an id and a frame.
        for (const c of [...(data.placed || []), ...(data.kept || [])]) {
          if (!c || !c.commentId || typeof c.frame !== 'number') continue;
          total += 1;
          if (completed[c.commentId] === true) done += 1;
        }
      }
      run.comments_total = total;
      run.comments_done = done;
    }
    return runs;
  }

  /**
   * Get all items for a run, in insertion order.
   */
  getItems(jobId) {
    const stmt = this.db.prepare(
      `SELECT id, job_id, item_key, item_type, item_data_json, state, resolution_json, resolved_at
       FROM result_items
       WHERE job_id = ?
       ORDER BY id`
    );
    return stmt.all(jobId).map(row => ({
      id: row.id,
      job_id: row.job_id,
      item_key: row.item_key,
      item_type: row.item_type,
      state: row.state,
      resolved_at: row.resolved_at,
      item_data: row.item_data_json ? JSON.parse(row.item_data_json) : null,
      resolution: row.resolution_json ? JSON.parse(row.resolution_json) : null
    }));
  }

  /**
   * Mark an item as resolved with an arbitrary resolution payload.
   */
  resolveItem(jobId, itemKey, resolution) {
    const stmt = this.db.prepare(
      `UPDATE result_items
       SET state = 'resolved', resolution_json = ?, resolved_at = ?
       WHERE job_id = ? AND item_key = ?`
    );
    stmt.run(JSON.stringify(resolution ?? null), Date.now(), jobId, itemKey);
    return { ok: true };
  }

  /**
   * Record a comment's done/reopened state on a saved Pull Comments report
   * item, so the report shows it after a restart. Stored in item_data.completed
   * as { [commentId]: boolean }; the item's own state is left alone.
   */
  setItemCommentCompleted(jobId, itemKey, commentId, completed) {
    const row = this.db.prepare(
      `SELECT item_data_json FROM result_items WHERE job_id = ? AND item_key = ?`
    ).get(jobId, itemKey);
    if (!row) return { ok: false, error: 'item not found' };
    const data = row.item_data_json ? JSON.parse(row.item_data_json) : {};
    data.completed = { ...(data.completed || {}), [commentId]: !!completed };
    this.db.prepare(
      `UPDATE result_items SET item_data_json = ? WHERE job_id = ? AND item_key = ?`
    ).run(JSON.stringify(data), jobId, itemKey);
    return { ok: true };
  }

  /**
   * Mark an item as skipped.
   */
  skipItem(jobId, itemKey) {
    const stmt = this.db.prepare(
      `UPDATE result_items
       SET state = 'skipped', resolved_at = ?
       WHERE job_id = ? AND item_key = ?`
    );
    stmt.run(Date.now(), jobId, itemKey);
    return { ok: true };
  }

  /**
   * Flip a single item back to pending so the reviewer can change their
   * earlier Skip / Apply decision. The previous resolution_json is cleared.
   * Note: for applied items, this does NOT undo the Resolve text write —
   * the caller is responsible for surfacing that nuance in the UI.
   */
  reopenItem(jobId, itemKey) {
    const stmt = this.db.prepare(
      `UPDATE result_items
       SET state = 'pending', resolution_json = NULL, resolved_at = NULL
       WHERE job_id = ? AND item_key = ?`
    );
    stmt.run(jobId, itemKey);
    return { ok: true };
  }

  /**
   * Reset all items in a run back to pending (for a full re-review).
   */
  resetRun(jobId) {
    const stmt = this.db.prepare(
      `UPDATE result_items
       SET state = 'pending', resolution_json = NULL, resolved_at = NULL
       WHERE job_id = ?`
    );
    stmt.run(jobId);
    return { ok: true };
  }

  /**
   * Delete a single run and all of its items. Used by the per-row "×" in the
   * Jobs panel so users can clear stuck or stale entries.
   */
  deleteRun(jobId) {
    this.db.prepare(`DELETE FROM result_items WHERE job_id = ?`).run(jobId);
    this.db.prepare(`DELETE FROM result_runs  WHERE job_id = ?`).run(jobId);
    return { ok: true };
  }

  /**
   * Delete all runs older than `olderThanMs`. Drives the "Clear older than N days"
   * sweep so the SQLite file doesn't grow unbounded over a user's lifetime.
   * Returns the count of deleted runs.
   */
  pruneRuns(olderThanMs) {
    const cutoff = Date.now() - Math.max(0, Number(olderThanMs) || 0);
    const targets = this.db
      .prepare(`SELECT job_id FROM result_runs WHERE created_at < ?`)
      .all(cutoff);
    if (targets.length === 0) return { ok: true, data: { deleted: 0 } };
    const deleteItems = this.db.prepare(`DELETE FROM result_items WHERE job_id = ?`);
    const deleteRun   = this.db.prepare(`DELETE FROM result_runs  WHERE job_id = ?`);
    for (const row of targets) {
      deleteItems.run(row.job_id);
      deleteRun.run(row.job_id);
    }
    return { ok: true, data: { deleted: targets.length } };
  }

  // ─── ATEM ingest log ──────────────────────────────────────

  /** Create a log entry for a new ingest run. Returns the new row id. */
  createAtemLog(session, ftpHost, dest, fileCount) {
    const stmt = this.db.prepare(
      `INSERT INTO atem_ingest_log (session, ftp_host, dest, file_count, state, started_at)
       VALUES (?, ?, ?, ?, 'running', ?)`
    );
    const result = stmt.run(session, ftpHost, dest, fileCount, Date.now());
    return result.lastInsertRowid;
  }

  /** Update a log entry (partial update — only provided keys are written). */
  updateAtemLog(id, { state, filesDone, error, finishedAt } = {}) {
    const fields = [];
    const values = [];
    if (state      !== undefined) { fields.push('state = ?');       values.push(state); }
    if (filesDone  !== undefined) { fields.push('files_done = ?');  values.push(filesDone); }
    if (error      !== undefined) { fields.push('error = ?');       values.push(error); }
    if (finishedAt !== undefined) { fields.push('finished_at = ?'); values.push(finishedAt); }
    if (fields.length === 0) return;
    const prev = state !== undefined
      ? this.db.prepare(`SELECT state FROM atem_ingest_log WHERE id = ?`).get(id)?.state
      : undefined;
    values.push(id);
    this.db.prepare(`UPDATE atem_ingest_log SET ${fields.join(', ')} WHERE id = ?`).run(...values);
    if (prev === 'running' && ['completed', 'failed', 'canceled'].includes(state)) this._atemEvent(id, state);
  }

  /** /editing event for a finished ATEM pull: "ATEM pull Session 3: 12 files, 4 cams, 61.2 GB". */
  _atemEvent(id, state) {
    try {
      const log = this.db.prepare(`SELECT session, error FROM atem_ingest_log WHERE id = ?`).get(id);
      if (!log) return;
      const t = this.db.prepare(
        `SELECT COUNT(*) AS files, COALESCE(SUM(size_bytes), 0) AS bytes, COUNT(DISTINCT cam_number) AS cams
           FROM atem_ingest_files WHERE log_id = ? AND state = 'done'`
      ).get(id) || {};
      const failed = this.db.prepare(
        `SELECT COUNT(*) AS n FROM atem_ingest_files WHERE log_id = ? AND state = 'failed'`
      ).get(id)?.n || 0;
      const parts = [`${t.files || 0} ${t.files === 1 ? 'file' : 'files'}`];
      if (t.cams) parts.push(`${t.cams} ${t.cams === 1 ? 'cam' : 'cams'}`);
      parts.push(gb(t.bytes));
      if (failed) parts.push(`${failed} failed`);
      const error = log.error ? String(log.error).slice(0, 160) : '';
      const details = { session: log.session, files: t.files || 0, bytes: t.bytes || 0, cams: t.cams || 0, failed };
      if (state === 'canceled') {
        this.emitEvent('ingest.atem.cancelled', { title: `ATEM pull ${log.session} stopped: ${parts.join(', ')}`, details });
      } else if (state === 'failed') {
        this.emitEvent('ingest.atem.failed', { title: `ATEM pull ${log.session} failed${error ? ` (${error})` : ''}`, details });
      } else {
        this.emitEvent('ingest.atem.finished', {
          title: `ATEM pull ${log.session}: ${parts.join(', ')}`, phase: failed ? 'failed' : undefined, details,
        });
      }
    } catch (_) { /* non-fatal */ }
  }

  /** Mark an individual file as done. */
  markAtemFileDone(logId, filename, destPath, camNumber, takeNumber, sizeBytes) {
    this.db.prepare(
      `INSERT INTO atem_ingest_files (log_id, session, filename, dest_path, cam_number, take_number, size_bytes, state)
       SELECT ?, session, ?, ?, ?, ?, ?, 'done' FROM atem_ingest_log WHERE id = ?
       ON CONFLICT(log_id, filename) DO UPDATE SET state='done', dest_path=excluded.dest_path`
    ).run(logId, filename, destPath, camNumber ?? null, takeNumber ?? null, sizeBytes ?? 0, logId);
  }

  /** Mark an individual file as failed. */
  markAtemFileFailed(logId, filename, error) {
    this.db.prepare(
      `INSERT INTO atem_ingest_files (log_id, session, filename, dest_path, state, error)
       SELECT ?, session, ?, '', 'failed', ? FROM atem_ingest_log WHERE id = ?
       ON CONFLICT(log_id, filename) DO UPDATE SET state='failed', error=excluded.error`
    ).run(logId, filename, error, logId);
  }

  /**
   * Return recent ingest logs, newest first.
   * Optionally filter by session name to check prior ingest status.
   */
  listAtemLogs(limit = 30, session = null) {
    if (session) {
      return this.db.prepare(
        `SELECT * FROM atem_ingest_log WHERE session = ? ORDER BY started_at DESC LIMIT ?`
      ).all(session, limit);
    }
    return this.db.prepare(
      `SELECT * FROM atem_ingest_log ORDER BY started_at DESC LIMIT ?`
    ).all(limit);
  }

  /** Mark any stale 'running' logs (e.g. from a crashed session) as interrupted. */
  clearStaleAtemLogs() {
    this.db.prepare(
      `UPDATE atem_ingest_log SET state = 'interrupted', finished_at = ?
       WHERE state = 'running'`
    ).run(Date.now());
  }

  // ─── Camera card ingest ───────────────────────────────────

  createCardIngestRun(id, startedAt) {
    this.db.prepare(
      `INSERT OR REPLACE INTO card_ingest_runs (id, state, started_at) VALUES (?, 'running', ?)`
    ).run(id, startedAt);
  }

  finishCardIngestRun(id, state, report) {
    this.db.prepare(
      `UPDATE card_ingest_runs SET state = ?, finished_at = ?, report_json = ? WHERE id = ?`
    ).run(state, Date.now(), JSON.stringify(report), id);
    this._cardEvent(state, report);
  }

  /** /editing event for a finished card ingest: "Card ingest E:, F: · 84 files, 212.4 GB, safe to format". */
  _cardEvent(state, run) {
    try {
      const cards = Array.isArray(run?.cards) ? run.cards : [];
      const sum = (k) => cards.reduce((t, c) => t + (Number(c.report?.[k]) || 0), 0);
      const copied = sum('copied');
      const failed = sum('failed');
      const bytes = sum('copiedBytes');
      const onNas = sum('onNas');
      const labels = cards.map((c) => c.label).filter(Boolean).join(', ') || 'cards';
      const safe = cards.length > 0 && cards.every((c) => c.report?.safeToFormat);
      const parts = [`${copied} ${copied === 1 ? 'file' : 'files'}`, gb(bytes)];
      if (onNas) parts.push(`${onNas} already on the NAS`);
      if (failed) parts.push(`${failed} failed`);
      else if (safe) parts.push('safe to format');
      const details = { cards: cards.length, copied, failed, bytes, onNas, safeToFormat: safe };
      if (state === 'canceled') {
        this.emitEvent('ingest.card.cancelled', { title: `Card ingest ${labels} stopped · ${parts.join(', ')}`, details });
      } else {
        this.emitEvent('ingest.card.finished', {
          title: `Card ingest ${labels} · ${parts.join(', ')}`, phase: failed ? 'failed' : undefined, details,
        });
      }
    } catch (_) { /* non-fatal */ }
  }

  addCardIngestFile({ runId, cardLabel, originalName, srcRelPath, destName, destPath, sizeBytes, sampleHash, fullHash }) {
    this.db.prepare(
      `INSERT INTO card_ingest_files
         (run_id, card_label, original_name, src_rel_path, dest_name, dest_path, size_bytes, sample_hash, full_hash, ingested_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(runId, cardLabel ?? null, originalName, srcRelPath ?? null, destName, destPath,
      sizeBytes, sampleHash, fullHash ?? null, Date.now());
  }

  /** Ledger rows for this content, newest first. */
  findCardIngestFiles(sizeBytes, sampleHash) {
    return this.db.prepare(
      `SELECT * FROM card_ingest_files WHERE size_bytes = ? AND sample_hash = ? ORDER BY ingested_at DESC`
    ).all(sizeBytes, sampleHash);
  }

  /** Mark runs left 'running' by a crashed session as interrupted. */
  clearStaleCardIngestRuns() {
    this.db.prepare(
      `UPDATE card_ingest_runs SET state = 'interrupted', finished_at = ? WHERE state = 'running'`
    ).run(Date.now());
  }

  // ─── Ingest history (ATEM pulls + card ingests, one list) ─

  /**
   * Every ingest run on this machine, newest first: what came in, when, and
   * where it went. Read-only view over atem_ingest_log/files and
   * card_ingest_runs (report_json) — nothing new is recorded for it.
   */
  listIngestHistory(limit = 300) {
    const out = [];

    const atemLogs = this.db.prepare(
      `SELECT * FROM atem_ingest_log ORDER BY started_at DESC LIMIT ?`
    ).all(limit);
    const atemFiles = this.db.prepare(
      `SELECT filename, dest_path, cam_number, size_bytes, state, error
         FROM atem_ingest_files WHERE log_id = ? ORDER BY cam_number, filename`
    );
    for (const log of atemLogs) {
      const files = atemFiles.all(log.id).map(f => ({
        name: f.filename,
        destName: f.dest_path ? f.dest_path.split(/[\\/]/).pop() : f.filename,
        path: f.dest_path || '',
        size: f.size_bytes || 0,
        state: f.state === 'done' ? 'copied' : f.state,
        group: f.cam_number != null ? `CAM ${f.cam_number}` : '',
        error: f.error || null,
      }));
      out.push({
        kind: 'atem',
        id: `atem-${log.id}`,
        startedAt: log.started_at,
        finishedAt: log.finished_at,
        state: log.state === 'completed' ? 'done' : log.state,
        title: log.session,
        source: log.ftp_host,
        dests: [log.dest],
        error: log.error || null,
        files,
      });
    }

    const cardRuns = this.db.prepare(
      `SELECT * FROM card_ingest_runs ORDER BY started_at DESC LIMIT ?`
    ).all(limit);
    const cardLedger = this.db.prepare(
      `SELECT card_label, original_name, dest_name, dest_path, size_bytes
         FROM card_ingest_files WHERE run_id = ? ORDER BY ingested_at`
    );
    for (const r of cardRuns) {
      let run = null;
      try { run = r.report_json ? JSON.parse(r.report_json) : null; } catch (_) { run = null; }
      const cards = Array.isArray(run?.cards) ? run.cards : [];
      let files = [];
      const dests = new Set();
      const labels = [];
      if (cards.length) {
        for (const c of cards) {
          if (c.label) labels.push(c.label);
          if (c.dest) dests.add(c.dest);
          if (c.stillDest) dests.add(c.stillDest);
          for (const f of c.files || []) {
            const destName = f.destName || f.name;
            const p = f.where || (f.dest ? `${f.dest.replace(/[\\/]+$/, '')}${f.dest.includes('\\') ? '\\' : '/'}${destName}` : '');
            files.push({
              name: f.name, destName, path: p, size: f.size || 0, state: f.state,
              group: c.label || '', error: f.error || null,
            });
          }
        }
      } else {
        // Interrupted before a report was saved: the ledger still has what landed.
        for (const f of cardLedger.all(r.id)) {
          if (f.card_label && !labels.includes(f.card_label)) labels.push(f.card_label);
          const dir = f.dest_path.slice(0, Math.max(f.dest_path.lastIndexOf('/'), f.dest_path.lastIndexOf('\\')));
          if (dir) dests.add(dir);
          files.push({
            name: f.original_name, destName: f.dest_name, path: f.dest_path, size: f.size_bytes || 0,
            state: 'copied', group: f.card_label || '', error: null,
          });
        }
      }
      out.push({
        kind: 'card',
        id: r.id,
        startedAt: r.started_at,
        finishedAt: r.finished_at,
        state: r.state,
        title: labels.join(', ') || 'Card',
        source: '',
        dests: [...dests],
        safeToFormat: cards.length > 0 && cards.every(c => c.report?.safeToFormat),
        error: null,
        files,
      });
    }

    out.sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
    return out.slice(0, limit);
  }

  // ─── Export / render runs ─────────────────────────────────

  // ─── Editing dashboard outbox ─────────────────────────────

  /**
   * Queue one event for LPOS /editing. Never throws — a lost event must not
   * break the work it describes.
   *   kind   — 'render.finished', 'upload.delivered', … (LPOS validates)
   *   fields — { title, phase?, projectId?, assetId?, details? }
   */
  emitEvent(kind, { title, phase, projectId, assetId, details } = {}) {
    try {
      if (!kind || !title) return;
      const event = {
        id: `ep-${crypto.randomUUID()}`,
        kind,
        at: new Date().toISOString(),
        title: String(title).slice(0, 200),
      };
      if (phase) event.phase = phase;
      if (projectId) event.project_id = String(projectId);
      if (assetId) event.asset_id = String(assetId);
      if (details && typeof details === 'object') event.details = details;
      this.db.prepare(`INSERT INTO ep_outbox (id, created_at, body) VALUES (?, ?, ?)`)
        .run(event.id, Date.now(), JSON.stringify(event));
      this.db.prepare(
        `DELETE FROM ep_outbox WHERE id IN (
           SELECT id FROM ep_outbox ORDER BY rowid DESC LIMIT -1 OFFSET ?)`
      ).run(OUTBOX_MAX);
    } catch (_) { /* non-fatal */ }
  }

  /** Oldest waiting events first, as sent on the wire. */
  takeOutbox(limit = 100) {
    return this.db.prepare(`SELECT body FROM ep_outbox ORDER BY rowid LIMIT ?`)
      .all(limit)
      .map((r) => { try { return JSON.parse(r.body); } catch (_) { return null; } })
      .filter(Boolean);
  }

  /** Forget events LPOS has recorded or refused. */
  dropOutbox(ids) {
    const list = (Array.isArray(ids) ? ids : []).filter((id) => typeof id === 'string');
    if (list.length === 0) return;
    this.db.prepare(`DELETE FROM ep_outbox WHERE id IN (${list.map(() => '?').join(',')})`).run(...list);
  }

  /** Event for an export row entering `state` from `prev`, or nothing. */
  _exportEvent(row, prev, state) {
    if (!row || prev === state) return;
    let jobs = [];
    try { jobs = JSON.parse(row.jobs_json || '[]'); } catch (_) { jobs = []; }
    const label = exportLabel(jobs);
    const error = row.error ? String(row.error).slice(0, 160) : '';
    let delivery = null;
    try { delivery = row.lpos_delivery_json ? JSON.parse(row.lpos_delivery_json) : null; } catch (_) { delivery = null; }
    const projectId = delivery?.project_id || row.project_id || null;
    const projectName = delivery?.project_name || row.project_name || null;
    const details = { exportId: row.export_id, files: jobs.length };
    if (error) details.error = error;

    switch (state) {
      case 'rendering':
        this.emitEvent('render.started', {
          title: `${prev === 'interrupted' ? 'Render resumed' : 'Rendering'} ${label}`,
          phase: 'running', projectId, details,
        });
        break;
      case 'completed':
        this.emitEvent('render.finished', { title: `Rendered ${label}`, projectId, details });
        break;
      case 'complete_unassigned':
        this.emitEvent('render.unassigned', { title: `${label} not assigned to a project`, details });
        break;
      case 'delivered':
        this.emitEvent('upload.delivered', {
          title: projectName ? `Delivered ${label} to ${projectName}` : `Delivered ${label}`,
          projectId,
          assetId: jobs.length === 1 && Array.isArray(delivery?.file_ids) ? delivery.file_ids[0] : null,
          details,
        });
        break;
      case 'partial':
        this.emitEvent('upload.failed', {
          title: `Some uploads failed: ${label}${error ? ` (${error})` : ''}`, projectId, details,
        });
        break;
      case 'failed':
        this.emitEvent(prev === 'uploading' ? 'upload.failed' : 'render.failed', {
          title: `${prev === 'uploading' ? 'Upload' : 'Render'} failed: ${label}${error ? ` (${error})` : ''}`,
          projectId, details,
        });
        break;
      case 'canceled':
        this.emitEvent('render.cancelled', { title: `Render cancelled: ${label}`, projectId, details });
        break;
      default:
        break;
    }
  }

  // ─── Export / render runs ─────────────────────────────────

  /**
   * Record a new export run (one render queue dispatched by EditPanel).
   * `state` is 'rendering' (started now) or 'queued'. `emit: false` skips the
   * "Rendering …" event (used for the per-file rows a finished batch splits into).
   */
  createExportRun({ exportId, targetDir, projectId, projectName, jobs, state = 'rendering', emit = true }) {
    const list = Array.isArray(jobs) ? jobs : [];
    this.db.prepare(
      `INSERT OR REPLACE INTO export_runs
         (export_id, target_dir, project_id, project_name, job_count, jobs_done, percent, state, jobs_json, started_at)
       VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?, ?)`
    ).run(
      exportId,
      targetDir || null,
      projectId || null,
      projectName || null,
      list.length,
      state,
      JSON.stringify(list),
      Date.now()
    );
    if (emit && state === 'rendering') {
      this._exportEvent(this.db.prepare(`SELECT * FROM export_runs WHERE export_id = ?`).get(exportId), null, state);
    }
    return exportId;
  }

  /**
   * Partial update of an export run (only provided keys are written). A state
   * change also queues the matching /editing event.
   */
  updateExportRun(exportId, { state, jobsDone, percent, jobs, error, finishedAt } = {}) {
    const prev = state !== undefined
      ? this.db.prepare(`SELECT state FROM export_runs WHERE export_id = ?`).get(exportId)?.state
      : undefined;
    const fields = [];
    const values = [];
    if (state      !== undefined) { fields.push('state = ?');       values.push(state); }
    if (jobsDone   !== undefined) { fields.push('jobs_done = ?');   values.push(jobsDone); }
    if (percent    !== undefined) { fields.push('percent = ?');     values.push(percent); }
    if (jobs       !== undefined) { fields.push('jobs_json = ?');   values.push(JSON.stringify(jobs)); }
    if (error      !== undefined) { fields.push('error = ?');       values.push(error); }
    if (finishedAt !== undefined) { fields.push('finished_at = ?'); values.push(finishedAt); }
    if (fields.length === 0) return;
    values.push(exportId);
    this.db.prepare(`UPDATE export_runs SET ${fields.join(', ')} WHERE export_id = ?`).run(...values);
    if (state !== undefined && prev !== undefined && prev !== state) {
      this._exportEvent(this.db.prepare(`SELECT * FROM export_runs WHERE export_id = ?`).get(exportId), prev, state);
    }
  }

  /**
   * Recent export runs, newest first, with JSON columns parsed back to arrays/objects.
   *
   * Backward-compatible signature — pass a number for the old behavior:
   *   listExportRuns(10)
   *
   * Or pass an options object for filtered queries (Phase 3.5 Exports UI):
   *   listExportRuns({ limit: 200, state: 'complete_unassigned' })
   *   listExportRuns({ state: ['delivered','complete_unassigned'] })
   *   listExportRuns({ source: 'reconciled', projectId: null })
   *   listExportRuns({ unassignedOnly: true })  // shorthand
   *   listExportRuns({ excludeState: 'user_dismissed' })  // soft-deletes hidden
   */
  listExportRuns(options = {}) {
    const opts = typeof options === 'number' ? { limit: options } : (options || {});
    const limit = Number.isFinite(opts.limit) ? opts.limit : 200;

    const where = [];
    const params = [];

    if (opts.unassignedOnly) {
      where.push(`state = 'complete_unassigned'`);
    }
    if (opts.state !== undefined && opts.state !== null) {
      if (Array.isArray(opts.state)) {
        if (opts.state.length > 0) {
          where.push(`state IN (${opts.state.map(() => '?').join(',')})`);
          params.push(...opts.state);
        }
      } else {
        where.push(`state = ?`);
        params.push(opts.state);
      }
    }
    // Allow callers to exclude one or more states (e.g. 'user_dismissed' so the
    // Exports UI doesn't surface soft-deleted orphans). Not unconditional —
    // the reconciler still needs to see user_dismissed rows so their JobIds
    // stay in trackedJobIds and don't trigger re-discovery.
    if (opts.excludeState !== undefined && opts.excludeState !== null) {
      if (Array.isArray(opts.excludeState)) {
        if (opts.excludeState.length > 0) {
          where.push(`state NOT IN (${opts.excludeState.map(() => '?').join(',')})`);
          params.push(...opts.excludeState);
        }
      } else {
        where.push(`state != ?`);
        params.push(opts.excludeState);
      }
    }
    if (opts.source) {
      where.push(`source = ?`);
      params.push(opts.source);
    }
    // hiddenFromJobpanel: true → only hidden rows; false → only visible rows;
    // undefined → all rows. JobPanel passes false; ExportsPanel omits the
    // option so both hidden and visible rows surface.
    if (opts.hiddenFromJobpanel === true) {
      where.push(`hidden_from_jobpanel = 1`);
    } else if (opts.hiddenFromJobpanel === false) {
      where.push(`hidden_from_jobpanel = 0`);
    }
    if (opts.projectId !== undefined) {
      if (opts.projectId === null) {
        where.push(`project_id IS NULL`);
      } else {
        where.push(`project_id = ?`);
        params.push(opts.projectId);
      }
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const sql = `SELECT * FROM export_runs ${whereSql} ORDER BY started_at DESC LIMIT ?`;
    params.push(limit);

    return this.db
      .prepare(sql)
      .all(...params)
      .map(row => ({
        ...row,
        jobs: row.jobs_json ? JSON.parse(row.jobs_json) : [],
        output_paths: row.output_paths_json ? JSON.parse(row.output_paths_json) : [],
        lpos_delivery: row.lpos_delivery_json ? JSON.parse(row.lpos_delivery_json) : null
      }));
  }

  /** Fetch a single export row by id, with the same JSON parsing as listExportRuns. */
  getExportRun(exportId) {
    const row = this.db
      .prepare(`SELECT * FROM export_runs WHERE export_id = ?`)
      .get(exportId);
    if (!row) return null;
    return {
      ...row,
      jobs: row.jobs_json ? JSON.parse(row.jobs_json) : [],
      output_paths: row.output_paths_json ? JSON.parse(row.output_paths_json) : [],
      lpos_delivery: row.lpos_delivery_json ? JSON.parse(row.lpos_delivery_json) : null
    };
  }

  /** Delete a single export run from the recent list. */
  deleteExportRun(exportId) {
    this.db.prepare(`DELETE FROM export_runs WHERE export_id = ?`).run(exportId);
  }

  /** Startup pass over exports left mid-flight by the previous session.
   *
   *  - EditPanel-queued exports that were rendering/uploading are marked
   *    'interrupted' with a "resuming" note and their ids returned, so main can
   *    re-attach to them once Resolve is connected (Resolve keeps rendering and
   *    the row still holds the JobIds, LPOS project and per-file upload state).
   *  - 'queued' batches are left alone: their render jobs are still sitting in
   *    Resolve's queue and can be started as before.
   *  - Reconciled orphans are left alone: the reconcile loop keeps updating them.
   *  `complete_unassigned` is untouched as before.
   *  Returns the ids to resume, newest first. */
  clearStaleExportRuns() {
    const rows = this.db.prepare(
      `SELECT export_id FROM export_runs
        WHERE state IN ('rendering', 'uploading')
          AND (source IS NULL OR source != 'reconciled')
        ORDER BY started_at DESC`
    ).all();
    this.db.prepare(
      `UPDATE export_runs SET state = 'interrupted', finished_at = ?,
              error = 'EditPanel was closed. Resuming when Resolve reconnects…'
        WHERE state IN ('rendering', 'uploading')
          AND (source IS NULL OR source != 'reconciled')`
    ).run(Date.now());
    return rows.map(r => r.export_id);
  }

  // ─── Phase 3.5 — orphan export reconciliation ────────────────

  /**
   * Insert (or replace) an orphan export discovered by reconciling Resolve's
   * render queue against export_runs. project_id is intentionally NULL —
   * orphans require explicit user assignment via the Exports UI before they
   * upload to LPOS. source='reconciled' distinguishes "we caught this" from
   * "the editor queued it" so the UI can render the right badge / badge text.
   */
  createOrphanExportRun({ exportId, targetDir, projectName, jobs, state = 'rendering', startedAt } = {}) {
    if (!exportId) throw new Error('createOrphanExportRun: exportId is required');
    const list = Array.isArray(jobs) ? jobs : [];
    // INSERT OR IGNORE is intentional: the reconciler keys orphan rows by
    // Resolve JobId (export_id = 'orphan_' + jobId). If a tick race ever
    // re-fires this insert for an already-tracked job, we must NOT reset
    // the row's state — an orphan in 'complete_unassigned' getting flipped
    // back to 'rendering' would lose the user's pending-action signal.
    const info = this.db.prepare(
      `INSERT OR IGNORE INTO export_runs
         (export_id, target_dir, project_id, project_name, job_count, jobs_done,
          percent, state, jobs_json, started_at, source)
       VALUES (?, ?, NULL, ?, ?, 0, 0, ?, ?, ?, 'reconciled')`
    ).run(
      exportId,
      targetDir || null,
      projectName || null,
      list.length,
      state,
      JSON.stringify(list),
      Number.isFinite(startedAt) ? startedAt : Date.now()
    );
    if (info.changes > 0 && state === 'rendering') {
      this._exportEvent(this.db.prepare(`SELECT * FROM export_runs WHERE export_id = ?`).get(exportId), null, state);
    }
    return { exportId, inserted: info.changes > 0 };
  }

  /**
   * Record the concrete on-disk file paths Resolve produced for this export.
   * Captured at render-completion time. Drives the Exports UI "Local" link
   * and the "Open folder" action.
   */
  setExportOutputPaths(exportId, outputPaths) {
    const paths = Array.isArray(outputPaths) ? outputPaths : [];
    this.db.prepare(
      `UPDATE export_runs SET output_paths_json = ? WHERE export_id = ?`
    ).run(JSON.stringify(paths), exportId);
  }

  /**
   * Record where this export landed in LPOS once the upload finishes.
   * delivery shape: { project_id, project_name, file_ids: [...], uploaded_at }
   * Powers the Exports UI's deep-link to the LPOS project row.
   */
  setExportLposDelivery(exportId, delivery) {
    this.db.prepare(
      `UPDATE export_runs SET lpos_delivery_json = ? WHERE export_id = ?`
    ).run(delivery ? JSON.stringify(delivery) : null, exportId);
  }

  /**
   * Assign an LPOS project to an orphan export. Does NOT trigger the upload —
   * the caller (IPC handler) kicks the existing upload flow afterward, then
   * the upload-finish hook calls setExportLposDelivery + setExportState('delivered').
   */
  assignExportProject(exportId, projectId, projectName) {
    this.db.prepare(
      `UPDATE export_runs SET project_id = ?, project_name = ? WHERE export_id = ?`
    ).run(projectId || null, projectName || null, exportId);
  }

  /** Generic state setter — wrapper around updateExportRun for clarity at call sites. */
  setExportState(exportId, state, extra = {}) {
    this.updateExportRun(exportId, { state, ...extra });
  }

  /** Hide / un-hide an export row from JobPanel without affecting its state
   *  or its visibility in ExportsPanel. Used by the JobPanel X button and the
   *  Clear-all action. */
  setExportHiddenFromJobpanel(exportId, hidden) {
    this.db.prepare(
      `UPDATE export_runs SET hidden_from_jobpanel = ? WHERE export_id = ?`
    ).run(hidden ? 1 : 0, exportId);
  }

  /**
   * Count exports in the `complete_unassigned` state, EXCLUDING rows the
   * editor has dismissed from JobPanel. Drives the Jobs-tab clearable pill
   * ("N exports awaiting assignment → Review"); when the editor dismisses
   * an orphan from JobPanel the row stays in DB (so ExportsPanel keeps the
   * concrete record) but the pill should also stop nagging — that's why
   * hidden_from_jobpanel is part of the count filter.
   *
   * Restricted to terminal-but-unassigned so still-rendering orphans don't
   * inflate the count.
   */
  countUnassignedExports() {
    const row = this.db.prepare(
      `SELECT COUNT(*) AS n FROM export_runs
       WHERE state = 'complete_unassigned' AND hidden_from_jobpanel = 0`
    ).get();
    return row?.n || 0;
  }

  close() {
    try { this.db.close(); } catch (_) { /* ignore */ }
  }
}

module.exports = { JobsDb };
