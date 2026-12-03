/**
 * IngestHistoryPanel — Prep page: every ATEM pull and card ingest run on this
 * machine, newest first. Answers "did I move that footage over?": search by
 * file name, session, card or folder; expand a run to see each file and where
 * it landed.
 *
 * Data: window.ingestAPI.history() → jobsDb.listIngestHistory (read-only view
 * over atem_ingest_log/files + card_ingest_runs). Refetches on open, on window
 * focus, and every 30s while open.
 *
 * Names are prefixed `ih` — babel-standalone scripts share one global scope.
 */

const IH_CHEVRON = (
  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <polyline points="9 6 15 12 9 18" />
  </svg>
);

const IH_FILE_STATE = {
  'copied':      'Copied',
  'on-nas':      'Already there',
  'skipped':     'Skipped',
  'failed':      'Failed',
  'canceled':    'Canceled',
  'unfinalized': 'Unfinalized',
  'waiting':     'Not copied',
  'pending':     'Not copied',
};

function ihBytes(n) {
  n = Number(n) || 0;
  if (n >= 1e12) return `${(n / 1e12).toFixed(2)} TB`;
  if (n >= 1e9)  return `${(n / 1e9).toFixed(1)} GB`;
  if (n >= 1e6)  return `${(n / 1e6).toFixed(0)} MB`;
  return `${Math.round(n / 1e3)} KB`;
}

function ihWhen(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function ihStatus(entry) {
  const failed = entry.files.filter(f => f.state === 'failed').length;
  if (entry.state === 'running')     return { cls: 'busy', label: 'Running' };
  if (entry.state === 'canceled')    return { cls: 'mute', label: 'Stopped' };
  if (entry.state === 'interrupted') return { cls: 'warn', label: 'Interrupted' };
  if (entry.state === 'failed')      return { cls: 'bad',  label: 'Failed' };
  if (failed)                        return { cls: 'bad',  label: `${failed} failed` };
  if (entry.kind === 'card' && entry.safeToFormat) return { cls: 'ok', label: 'Safe to format' };
  return { cls: 'ok', label: 'Done' };
}

function ihSummary(entry) {
  const copied = entry.files.filter(f => f.state === 'copied');
  const there  = entry.files.filter(f => f.state === 'on-nas').length;
  const parts = [`${copied.length} ${copied.length === 1 ? 'file' : 'files'} copied`, ihBytes(copied.reduce((s, f) => s + f.size, 0))];
  if (there) parts.push(`${there} already there`);
  return parts.join(' · ');
}

function ihMatches(text, q) {
  return !!text && String(text).toLowerCase().includes(q);
}

function IngestHistoryRow({ entry, query, forceOpen }) {
  const [open, setOpen] = React.useState(false);
  const [showError, setShowError] = React.useState('');
  const expanded = open || forceOpen;
  const status = ihStatus(entry);
  const files = query
    ? entry.files.filter(f => ihMatches(f.name, query) || ihMatches(f.destName, query) || ihMatches(f.path, query))
    : entry.files;
  const shown = files.length || !query ? files : entry.files;

  async function show(p) {
    setShowError('');
    const res = await window.ingestAPI.show(p);
    if (!res?.ok) setShowError(res?.error || 'Could not open');
  }

  return (
    <div className={`exports-row exports-row-${status.cls} ih-row`}>
      <header className="exports-row-head ih-row-head" onClick={() => setOpen(o => !o)}>
        <span className={`ih-chevron${expanded ? ' open' : ''}`} aria-hidden="true">{IH_CHEVRON}</span>
        <span className="ih-kind">{entry.kind === 'atem' ? 'ATEM' : 'Card'}</span>
        <span className="exports-row-title" title={entry.title}>{entry.title}</span>
        <span className="exports-row-status">{status.label}</span>
        <span className="exports-row-time" title={ihWhen(entry.startedAt)}>{ihWhen(entry.startedAt)}</span>
      </header>
      <div className="ih-meta">
        <span>{ihSummary(entry)}</span>
        {entry.dests.map(d => (
          <button key={d} type="button" className="ih-path" title={`Open ${d}`} onClick={() => show(d)}>→ {d}</button>
        ))}
      </div>
      {entry.error && <div className="exports-row-error-line" title={entry.error}>{entry.error}</div>}
      {showError && <div className="exports-row-error-line">{showError}</div>}
      {expanded && (
        <div className="ih-files">
          {shown.length === 0 && <div className="ih-file ih-file-empty">No files recorded</div>}
          {shown.map((f, i) => (
            <div key={`${f.path}-${i}`} className={`ih-file ih-file-${f.state}`}>
              <span className="ih-file-group">{f.group}</span>
              <span className="ih-file-name" title={f.name}>
                {f.name}{f.destName && f.destName !== f.name ? ` → ${f.destName}` : ''}
              </span>
              <span className="ih-file-size">{ihBytes(f.size)}</span>
              <span className="ih-file-state" title={f.error || ''}>{IH_FILE_STATE[f.state] || f.state}</span>
              {f.path
                ? <button type="button" className="ih-path ih-file-path" title={f.path} onClick={() => show(f.path)}>{f.path}</button>
                : <span className="ih-file-path" />}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function IngestHistoryPanel() {
  const [open, setOpen] = React.useState(true);
  const [entries, setEntries] = React.useState(null);
  const [error, setError] = React.useState('');
  const [search, setSearch] = React.useState('');
  const [kind, setKind] = React.useState('all');

  const load = React.useCallback(async () => {
    try {
      const res = await window.ingestAPI.history(300);
      if (res?.ok) { setEntries(res.data || []); setError(''); }
      else setError(res?.error || 'Could not load ingest history');
    } catch (err) {
      setError(err?.message || String(err));
    }
  }, []);

  React.useEffect(() => {
    if (!open) return undefined;
    load();
    const t = setInterval(load, 30_000);
    window.addEventListener('focus', load);
    return () => { clearInterval(t); window.removeEventListener('focus', load); };
  }, [open, load]);

  const q = search.trim().toLowerCase();
  const visible = (entries || []).filter(e => {
    if (kind !== 'all' && e.kind !== kind) return false;
    if (!q) return true;
    return ihMatches(e.title, q) || ihMatches(e.source, q) || e.dests.some(d => ihMatches(d, q))
      || e.files.some(f => ihMatches(f.name, q) || ihMatches(f.destName, q) || ihMatches(f.path, q));
  });

  return (
    <section className="exports-panel">
      <h2 className="exports-heading">
        <button
          type="button"
          className={`exports-heading-toggle${open ? ' open' : ''}`}
          onClick={() => setOpen(o => !o)}
          aria-expanded={open}
        >
          <span className="exports-heading-chevron" aria-hidden="true">{IH_CHEVRON}</span>
          Ingest history
        </button>
      </h2>

      {open && (
        <div className="exports-body">
          <div className="exports-filters">
            {[['all', 'All'], ['card', 'Cards'], ['atem', 'ATEM']].map(([k, label]) => (
              <button key={k} type="button" className={`exports-filter${kind === k ? ' active' : ''}`} onClick={() => setKind(k)}>{label}</button>
            ))}
            <span className="exports-filter-spacer" />
            <input
              type="search"
              className="settings-input ih-search"
              placeholder="Search file, card, session or folder"
              value={search}
              onChange={e => setSearch(e.target.value)}
            />
          </div>
          {error && <div className="exports-row-error-line">{error}</div>}
          {entries && visible.length === 0 && (
            <p className="hint exports-empty">{q ? 'No matches' : 'No ingests yet'}</p>
          )}
          <div className="exports-list">
            {visible.map(e => (
              <IngestHistoryRow key={e.id} entry={e} query={q} forceOpen={!!q && !ihMatches(e.title, q)} />
            ))}
          </div>
        </div>
      )}
    </section>
  );
}
