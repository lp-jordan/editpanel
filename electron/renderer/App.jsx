const SESSION_STATUS_CODES = new Set([
  'CONNECTED',
  'DISCONNECTED',
  'PROJECT_CLOSED',
  'TIMELINE_CLOSED',
  'ERROR'
]);

const SESSION_NEGATIVE_STATUS_CODES = new Set(['DISCONNECTED', 'PROJECT_CLOSED', 'TIMELINE_CLOSED', 'ERROR']);

const NAV_ITEMS = [
  { route: '/prep', label: 'Prep' },
  { route: '/edit', label: 'Edit' },
  { route: '/deliver', label: 'Deliver' }
];

const ROUTE_LABELS = {
  '/prep': 'Prep',
  '/edit': 'Edit',
  '/deliver': 'Deliver',
  '/settings': 'Settings',
  '/cut-through': 'Cut-through',
  '/graphics': 'Graphics'
};

// keeps its own state: opening the Console or a toast shouldn't redraw it
const CutThroughPageMemo = React.memo(CutThroughPage);

// Settings → Mark range: turn a keydown into an Electron accelerator ("Ctrl+Alt+M").
// Needs at least one modifier unless it's a function key, so plain typing keys aren't stolen system-wide.
function keyEventToAccelerator(e) {
  const code = e.code || '';
  let key = '';
  if (/^Key[A-Z]$/.test(code)) key = code.slice(3);
  else if (/^Digit[0-9]$/.test(code)) key = code.slice(5);
  else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(code)) key = code;
  else if (/^Numpad[0-9]$/.test(code)) key = 'num' + code.slice(6);
  else {
    const named = {
      Space: 'Space', Enter: 'Enter', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
      Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown', Insert: 'Insert',
      Minus: '-', Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'",
      Comma: ',', Period: '.', Slash: '/', Backslash: '\\', Backquote: '`'
    };
    key = named[code] || '';
  }
  if (!key) return '';
  const mods = [];
  if (e.ctrlKey) mods.push('Ctrl');
  if (e.metaKey) mods.push('Super');
  if (e.altKey) mods.push('Alt');
  if (e.shiftKey) mods.push('Shift');
  if (!mods.length && !/^F\d+$/.test(key)) return '';
  return [...mods, key].join('+');
}

function getRouteFromHash() {
  const hash = window.location.hash || '#/';
  const route = hash.replace(/^#/, '') || '/';
  return ROUTE_LABELS[route] ? route : '/';
}

function navigateTo(route) {
  window.location.hash = route === '/' ? '#/' : `#${route}`;
}

function HomeIcon({ size = 15 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="currentColor" stroke="none" aria-hidden="true">
      <path d="M10 20v-6h4v6h5v-8h3L12 3 2 12h3v8z" />
    </svg>
  );
}

function GearIcon({ size = 16 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

// Top-left custom window controls for the frameless shell. Three small colored
// circles, hidden until the user hovers the top-left corner (or tabs into one).
// No icons — buttons rely on color + aria-label/title for identity. Close hides
// to tray (background jobs keep running, tray icon reopens). Anchor flips the
// window into a right-edge always-on-top persistent panel; gold button shows
// active state while anchored. The host .app-shell also gets an .is-anchored
// modifier so layout tweaks for narrow widths can be scoped cleanly.
function WindowControls({ anchored }) {
  const onClose = React.useCallback(() => window.windowAPI?.close(), []);
  const onMinimize = React.useCallback(() => window.windowAPI?.minimize(), []);
  const onToggleAnchor = React.useCallback(() => {
    // Fire-and-forget. The main process broadcasts anchor-state on success,
    // which is what flips the button's visual active state — we don't need
    // the resolved value here.
    window.windowAPI?.toggleAnchor().catch(() => {});
  }, []);
  return (
    <div className="window-controls" role="group" aria-label="Window controls">
      <button
        type="button"
        className="window-control window-control-close"
        aria-label="Close (keep running in tray)"
        title="Close (keep running in tray)"
        onClick={onClose}
      />
      <button
        type="button"
        className="window-control window-control-minimize"
        aria-label="Minimize"
        title="Minimize"
        onClick={onMinimize}
      />
      <button
        type="button"
        className={`window-control window-control-anchor${anchored ? ' is-active' : ''}`}
        aria-label={anchored ? 'Un-anchor panel' : 'Anchor panel to right'}
        title={anchored ? 'Un-anchor panel' : 'Anchor panel to right'}
        aria-pressed={anchored}
        onClick={onToggleAnchor}
      />
    </div>
  );
}

function HoverNav({ route, onNavigate }) {
  return (
    <nav className="navbar">
      {/* Non-drag cutout so the top-left window-controls stay clickable — the
          navbar is a full-width drag region that otherwise swallows them. */}
      <div className="navbar-corner-nodrag" aria-hidden="true" />
      <div className="navbar-pill">
        <button type="button" className="navbar-home" aria-label="Home" onClick={() => onNavigate('/')}>
          <HomeIcon />
        </button>
        <span className="navbar-sep" />
        {NAV_ITEMS.map((item) => (
          <button
            key={item.route}
            type="button"
            className={`navbar-link${route === item.route ? ' active' : ''}`}
            onClick={() => onNavigate(item.route)}
          >
            {item.label}
          </button>
        ))}
        <span className="navbar-sep" />
        <button
          type="button"
          className={`navbar-gear${route === '/settings' ? ' active' : ''}`}
          aria-label="Settings"
          onClick={() => onNavigate('/settings')}
        >
          <GearIcon />
        </button>
      </div>
    </nav>
  );
}

function App() {
  const [route, setRoute] = React.useState(() => getRouteFromHash());
  const [project, setProject] = React.useState('');
  // LPOS projects the open Resolve project feeds (click the project name to set)
  const [projectLinks, setProjectLinks] = React.useState([]);
  const [projectLinkOpen, setProjectLinkOpen] = React.useState(false);
  const [timeline, setTimeline] = React.useState('');
  const [connected, setConnected] = React.useState(false);
  const [consoleOpen, setConsoleOpen] = React.useState(false);
  const [workerAvailability, setWorkerAvailability] = React.useState({ resolve: true, media: true });
  const [dashboard, setDashboard] = React.useState({ jobs: [], logs_by_job_step: {} });
  const [jobPanelOpen, setJobPanelOpen] = React.useState(false);
  const [feedbackOpen, setFeedbackOpen] = React.useState(false);
  const [activeResultJobId, setActiveResultJobId] = React.useState(null);
  const [atemIngestOpen, setAtemIngestOpen]   = React.useState(false);
  const [cardIngestOpen, setCardIngestOpen]   = React.useState(false);
  const [createMulticamOpen, setCreateMulticamOpen] = React.useState(false);
  const [exportOpen, setExportOpen]           = React.useState(false);
  const [activeExport, setActiveExport]       = React.useState(null);
  const [cutThroughRun, setCutThroughRun]     = React.useState(null);
  const [cardRun, setCardRun]                 = React.useState(null);
  const [atemRun, setAtemRun]                 = React.useState(null);
  const [openSeqOpen, setOpenSeqOpen]         = React.useState(false);
  // Phase 3.5: bumps when the Jobs-tab "exports awaiting assignment" pill is
  // clicked. ExportsPanel observes the change and expands itself filtered to
  // 'unassigned'. We use a counter instead of a boolean so successive clicks
  // re-trigger the focus effect cleanly.
  const [exportsFocusToken, setExportsFocusToken] = React.useState(0);
  const [exportsFocusFilter, setExportsFocusFilter] = React.useState('unassigned');
  const [exportVersion, setExportVersion]     = React.useState(0);
  // Sticky Resolve-worker advisory (e.g. external scripting disabled, crash
  // loop). Driven by `resolve-advisory` IPC; null when nothing actionable.
  const [resolveAdvisory, setResolveAdvisory] = React.useState(null);
  // User-dismissed advisory: hides the banner until a new advisory.code or
  // a CONNECTED status comes through. Track by code so re-emitting the same
  // condition doesn't re-show what the user already chose to silence.
  const [dismissedAdvisoryCode, setDismissedAdvisoryCode] = React.useState(null);
  // r2ManagerOpen removed 2026-05-27 — cold-storage management lives in LPOS now.

  // Anchor mode (right-edge always-on-top persistent panel). State mirrors the
  // main process; we read it once on mount and then keep it in sync via the
  // 'anchor-state' broadcast. Drives the gold button's active style and the
  // shell-level .is-anchored class so narrow-width layout tweaks can be scoped.
  const [anchored, setAnchored] = React.useState(false);

  // Settings state
  const [settingsDraft, setSettingsDraft] = React.useState({ displayName: '', lposUrl: '', atemHost: '', useSystemPython: false, markRangeHotkey: 'Alt+Shift+M', markRangeSeconds: '10' });
  const [markRangeError, setMarkRangeError] = React.useState('');
  const [settingsSaved, setSettingsSaved] = React.useState(false);
  const [lposUrl, setLposUrl] = React.useState('');
  // 'unconfigured' | 'ok' | 'error' | 'signed-out'
  const [lposStatus, setLposStatus] = React.useState('unconfigured');
  // Identity of the currently signed-in LPOS user on this machine
  const [epUserEmail, setEpUserEmail] = React.useState('');
  const [epMachineName, setEpMachineName] = React.useState('');
  const [signinBusy, setSigninBusy] = React.useState(false);

  // Load the open Resolve project's LPOS links whenever it or LPOS changes.
  React.useEffect(() => {
    if (!project || lposStatus !== 'ok' || !window.lposAPI?.getProjectLinks) { setProjectLinks([]); return; }
    let cancelled = false;
    window.lposAPI.getProjectLinks(project)
      .then((r) => { if (!cancelled) setProjectLinks(r?.ok ? (r.data?.projects || []) : []); })
      .catch(() => { if (!cancelled) setProjectLinks([]); });
    return () => { cancelled = true; };
  }, [project, lposStatus]);
  // { text, tone: 'ok' | 'error' } | null
  const [signinMessage, setSigninMessage] = React.useState(null);

  // Spellcheck custom-dictionary (allowlist) state
  const [allowlist, setAllowlist] = React.useState([]);
  const [allowlistDraft, setAllowlistDraft] = React.useState('');
  const [allowlistError, setAllowlistError] = React.useState('');

  // Settings → Advanced is collapsed by default (Python interpreter, Slate spans).
  const [advancedOpen, setAdvancedOpen] = React.useState(false);

  // Toast: one short transient message near the bottom-left, so a click on a
  // task shows its result where the user is looking (the full detail still
  // goes to the Console via appendLog). One at a time; a new toast replaces
  // the current one. tone: 'info' | 'success' | 'warning' | 'error'.
  const [toast, setToast] = React.useState(null);
  const toastTimerRef = React.useRef(null);

  // Reconnect in flight: set by handleConnect, cleared by the next CONNECTED
  // status (→ success toast) or a timeout (→ "Resolve not connected." toast).
  const [reconnecting, setReconnecting] = React.useState(false);
  const reconnectTimerRef = React.useRef(null);

  const appendLog = React.useCallback((msg) => {
    consoleLog.push(msg);
  }, []);

  // A newly inserted camera card opens Card ingest (first poll at launch
  // reports no additions, so cards already mounted don't pop it).
  React.useEffect(() => {
    if (!window.cardIngestAPI) return undefined;
    return window.cardIngestAPI.onCards(({ added }) => {
      if (added && added.length) setCardIngestOpen(true);
    });
  }, []);

  const showToast = React.useCallback((text, opts = {}) => {
    const { tone = 'info', detail = null, duration = 4500 } = opts;
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast({ id: Date.now(), text, tone, detail });
    toastTimerRef.current = setTimeout(() => setToast(null), duration);
  }, []);

  // Open the Jobs panel on a specific tab, optionally highlighting one row
  // (by result-run id). Used when a task the editor just ran reports into Jobs,
  // so the panel lands on THAT task rather than whichever tab was last open.
  // The status-bar Jobs button still toggles without changing the tab.
  const [jobPanelFocus, setJobPanelFocus] = React.useState(null);
  const openJobsTo = React.useCallback((tab, highlightId = null, section = null) => {
    setJobPanelFocus({ tab, highlightId, section, n: Date.now() });
    setJobPanelOpen(true);
  }, []);

  // Other online editpanel machines (from LPOS, refreshed with each heartbeat).
  const [peers, setPeers] = React.useState([]);
  React.useEffect(() => {
    const api = window.peersAPI;
    if (!api) return undefined;
    api.list().then(res => setPeers(res?.data ?? [])).catch(() => {});
    return api.onChange(list => setPeers(Array.isArray(list) ? list : []));
  }, []);
  const busyPeers = peers.filter(p => (p.activeJobs || []).length > 0);

  const dismissToast = React.useCallback(() => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    setToast(null);
  }, []);

  React.useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
  }, []);

  const finishReconnect = React.useCallback(() => {
    if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
    reconnectTimerRef.current = null;
    setReconnecting(false);
  }, []);

  const formatDuration = React.useCallback((milliseconds) => {
    if (!Number.isFinite(milliseconds) || milliseconds <= 0) return '-';
    const seconds = Math.round(milliseconds / 1000);
    const minutes = Math.floor(seconds / 60);
    const remSeconds = seconds % 60;
    if (minutes > 0) return `${minutes}m ${remSeconds}s`;
    return `${remSeconds}s`;
  }, []);

  // Load preferences (including ep sign-in identity)
  const loadPreferences = React.useCallback(() => {
    if (!window.electronAPI?.getPreferences) return;
    window.electronAPI.getPreferences()
      .then((result) => {
        const prefs = result?.data || {};
        const name = prefs.displayName || '';
        // Stored under lposBaseUrl (the canonical key written on save)
        const url = prefs.lposBaseUrl || 'https://lpos.leaderpass.com';
        const atem = prefs.atemFtpHost || '172.20.10.241';
        const useSystemPython = Boolean(prefs.useSystemPython);
        const markRangeHotkey = prefs.markRangeHotkey === undefined ? 'Alt+Shift+M' : String(prefs.markRangeHotkey || '');
        const markRangeSeconds = String(Number(prefs.markRangeSeconds) > 0 ? prefs.markRangeSeconds : 10);
        setSettingsDraft({ displayName: name, lposUrl: url, atemHost: atem, useSystemPython, markRangeHotkey, markRangeSeconds });
        setLposUrl(url);
        setEpUserEmail(prefs.epUserEmail || '');
        setEpMachineName(prefs.epMachineName || '');
      })
      .catch(() => null);
  }, []);

  React.useEffect(() => {
    loadPreferences();
  }, [loadPreferences]);

  // Load the spellcheck custom dictionary (allowlist) once on mount.
  const loadAllowlist = React.useCallback(() => {
    if (!window.spellcheckAPI?.listAllowlist) return;
    window.spellcheckAPI.listAllowlist()
      .then((res) => { if (res?.ok) setAllowlist(res.words || []); })
      .catch(() => null);
  }, []);

  React.useEffect(() => {
    loadAllowlist();
  }, [loadAllowlist]);

  const handleAddAllowWord = React.useCallback(() => {
    const word = allowlistDraft.trim();
    if (!word || !window.spellcheckAPI?.addWord) return;
    setAllowlistError('');
    window.spellcheckAPI.addWord(word)
      .then((res) => {
        if (res?.ok) {
          setAllowlist(res.words || []);
          setAllowlistDraft('');
        } else {
          // Keep the friendly validation message; anything else is raw → Console.
          if (res?.error) appendLog(`Dictionary add failed: ${res.error}`);
          setAllowlistError(/at least one letter/i.test(res?.error || '')
            ? 'Enter a word with at least one letter.'
            : 'Couldn’t add the word.');
        }
      })
      .catch((err) => {
        appendLog(`Dictionary add error: ${err?.message || String(err)}`);
        setAllowlistError('Couldn’t add the word.');
      });
  }, [allowlistDraft, appendLog]);

  const handleRemoveAllowWord = React.useCallback((word) => {
    if (!window.spellcheckAPI?.removeWord) return;
    setAllowlistError('');
    window.spellcheckAPI.removeWord(word)
      .then((res) => { if (res?.ok) setAllowlist(res.words || []); })
      .catch(() => null);
  }, []);

  // Listen for the SSO callback result — fires after the user approves on /ep/link.
  React.useEffect(() => {
    if (!window.lposAPI?.onLinkResult) return;
    const unsubscribe = window.lposAPI.onLinkResult((payload) => {
      setSigninBusy(false);
      if (payload?.ok) {
        setSigninMessage({ text: `Signed in as ${payload.user || 'LPOS user'}.`, tone: 'ok' });
        appendLog(`LPOS sign-in succeeded for ${payload.user || 'user'}`);
        loadPreferences();
        // Force an immediate health re-check
        setLposStatus('unconfigured');
      } else {
        // Plain message on screen; the raw reason (e.g. "denied") goes to the Console.
        const err = payload?.error || 'unknown';
        setSigninMessage({ text: err === 'denied' ? 'Sign-in canceled.' : 'Sign-in failed.', tone: 'error' });
        appendLog(`LPOS sign-in failed: ${err}`);
      }
      setTimeout(() => setSigninMessage(null), 4000);
    });
    return unsubscribe;
  }, [appendLog, loadPreferences]);

  const handleSigninStart = React.useCallback(async () => {
    if (!window.lposAPI?.signinStart) return;
    setSigninBusy(true);
    setSigninMessage(null);
    try {
      const result = await window.lposAPI.signinStart();
      if (!result?.ok) {
        setSigninBusy(false);
        setSigninMessage({ text: 'Sign-in failed. Couldn’t open the browser.', tone: 'error' });
        appendLog(`LPOS sign-in: could not open browser: ${result?.error || 'unknown'}`);
      }
      // Otherwise stay busy until onLinkResult fires
    } catch (err) {
      setSigninBusy(false);
      setSigninMessage({ text: 'Sign-in failed. Couldn’t open the browser.', tone: 'error' });
      appendLog(`LPOS sign-in: could not open browser: ${err?.message || err}`);
    }
  }, [appendLog]);

  const handleSignout = React.useCallback(async () => {
    if (!window.lposAPI?.signout) return;
    try {
      await window.lposAPI.signout();
      setEpUserEmail('');
      setEpMachineName('');
      setSigninMessage({ text: 'Signed out.', tone: 'ok' });
      setLposStatus('signed-out');
      setTimeout(() => setSigninMessage(null), 3000);
      appendLog('LPOS signed out');
    } catch (err) {
      setSigninMessage({ text: 'Sign-out failed.', tone: 'error' });
      appendLog(`LPOS sign-out failed: ${err?.message || err}`);
    }
  }, [appendLog]);

  // Poll LPOS health every 30 s — drives the status bar indicator
  React.useEffect(() => {
    if (!window.lposAPI) return;

    async function checkLpos() {
      if (!lposUrl) {
        setLposStatus('unconfigured');
        return;
      }
      try {
        const result = await window.lposAPI.health();
        if (result?.ok) {
          setLposStatus('ok');
        } else if (result?.error && /not signed in|not configured/i.test(result.error)) {
          setLposStatus('signed-out');
        } else {
          setLposStatus('error');
        }
      } catch {
        setLposStatus('error');
      }
    }

    checkLpos();
    const timer = setInterval(checkLpos, 30_000);
    return () => clearInterval(timer);
  }, [lposUrl]);

  React.useEffect(() => {
    const onHashChange = () => setRoute(getRouteFromHash());
    window.addEventListener('hashchange', onHashChange);
    onHashChange();
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  // Subscribe to anchor-state from the main process. Reads the persisted state
  // once on mount (covers the case where boot-time anchor restore happened
  // before the renderer was ready) and then keeps in sync via broadcast.
  React.useEffect(() => {
    if (!window.windowAPI) return;
    window.windowAPI.getAnchorState().then((r) => {
      if (r?.ok && r.data) setAnchored(Boolean(r.data.isAnchored));
    }).catch(() => {});
    const off = window.windowAPI.onAnchorState((payload) => {
      setAnchored(Boolean(payload?.isAnchored));
    });
    return () => { if (off) off(); };
  }, []);

  // Background export tracking — drives the Jobs panel "Exports" section and
  // the floating Jobs pill. The render runs in the main process, so progress
  // keeps flowing even after the picker overlay is closed.
  React.useEffect(() => {
    if (!window.exportsAPI) return;
    window.exportsAPI.getActive().then((r) => setActiveExport(r?.data || null)).catch(() => {});
    const offProgress = window.exportsAPI.onProgress((snap) => setActiveExport(snap));
    const offComplete = window.exportsAPI.onComplete((snap) => {
      setActiveExport(null);
      setExportVersion((v) => v + 1);
      if (snap?.state) {
        const uploaded = (snap.jobs || []).filter((j) => j.uploadStatus === 'uploaded').length;
        const uploadNote = snap.projectName ? ` · ${uploaded} uploaded to ${snap.projectName}` : '';
        appendLog(`[export] ${snap.state}${snap.error ? ` — ${snap.error}` : ''} · ${snap.jobs?.length || 0} timeline(s)${uploadNote}`);
      }
    });
    // A queued batch (or a drained chain) bumps the version so the JobPanel's
    // queued-batch list refreshes without needing to be reopened.
    const offQueued = window.exportsAPI.onQueued
      ? window.exportsAPI.onQueued(() => setExportVersion((v) => v + 1))
      : null;
    return () => { offProgress && offProgress(); offComplete && offComplete(); offQueued && offQueued(); };
  }, [appendLog]);

  React.useEffect(() => {
    if (!window.electronAPI) return;

    const workerUnavailableMessagePattern = /worker unavailable$/i;

    const unsubscribeStatus = window.electronAPI.onHelperStatus((status) => {
      if (status?.code === 'WORKER_AVAILABLE' || status?.code === 'WORKER_UNAVAILABLE') {
        setWorkerAvailability((prev) => ({ ...prev, [status?.worker || 'resolve']: Boolean(status.ok) }));
      }

      if (status?.worker && status.worker !== 'resolve' && status.code !== 'CONNECTED') return;
      if (!SESSION_STATUS_CODES.has(status?.code) && !status?.error) return;

      appendLog(`Status: ${status.code}${status.error ? ` - ${status.error}` : ''}`);
      if (status.code === 'CONNECTED' && status.ok) {
        setConnected(true);
        // Close the loop on a user-clicked Reconnect.
        if (reconnectTimerRef.current) {
          finishReconnect();
          showToast('Resolve connected.', { tone: 'success' });
        }
        if (status.data?.project) setProject(status.data.project);
        if (status.data?.timeline) setTimeline(status.data.timeline);
      } else if (SESSION_NEGATIVE_STATUS_CODES.has(status.code) || status?.error) {
        setConnected(false);
        setProject('');
        setTimeline('');
      }
    });

    const unsubscribeMessage = window.electronAPI.onHelperMessage((payload) => {
      const entry = typeof payload === 'string' ? payload : JSON.stringify(payload);
      if (workerUnavailableMessagePattern.test(entry)) return;
      appendLog(entry);
    });

    const unsubscribeWorkerEvents = window.electronAPI.onWorkerEvent?.((event) => {
      if (!event || typeof event !== 'object') return;

      if (event.type === 'log' && event.message) {
        appendLog(`[${event.worker || 'worker'}] ${event.message}`);
        return;
      }

      if (event.type === 'status' && (event.code || event.error)) {
        appendLog(`[${event.worker || 'worker'}] ${event.code || 'STATUS'}${event.error ? ` - ${event.error}` : ''}`);
        return;
      }

      if (event.type === 'progress') {
        appendLog(`[${event.worker || 'worker'}] ${event.data?.message || event.code || 'progress'}`);
      }
    });

    const unsubscribeAdvisory = window.electronAPI.onResolveAdvisory?.((advisory) => {
      // null payload = main cleared (e.g. CONNECTED arrived). Reset the
      // dismiss-code too so a future advisory shows up fresh.
      if (!advisory) {
        setResolveAdvisory(null);
        setDismissedAdvisoryCode(null);
        return;
      }
      setResolveAdvisory(advisory);
      // A new code overrides any prior dismiss.
      setDismissedAdvisoryCode((prev) => (prev === advisory.code ? prev : null));
    });

    const unsubscribeJobEvents = window.electronAPI.onJobEvent((event) => {
      if (event?.type === 'step_progress' && event?.worker === 'media') {
        const timingLabel = Number.isFinite(event?.timing_ms) ? ` (${formatDuration(event.timing_ms)})` : '';
        const errorLabel = event?.error?.message ? ` - ${event.error.message}` : '';
        appendLog(`[media-step] ${event.step_id || 'unknown'} ${event.state || 'progress'}${timingLabel}${errorLabel}`);
      }

      if (event?.type === 'job_state' && event?.job_id) {
        appendLog(`[job] ${event.job_id} -> ${event.state}`);
      }

      window.electronAPI.dashboardSnapshot()
        .then((result) => setDashboard(result?.data || { jobs: [], logs_by_job_step: {} }))
        .catch(() => null);
    });

    return () => {
      unsubscribeStatus && unsubscribeStatus();
      unsubscribeMessage && unsubscribeMessage();
      unsubscribeJobEvents && unsubscribeJobEvents();
      unsubscribeWorkerEvents && unsubscribeWorkerEvents();
      unsubscribeAdvisory && unsubscribeAdvisory();
    };
  }, [appendLog, formatDuration, finishReconnect, showToast]);

  React.useEffect(() => {
    if (!window.electronAPI?.dashboardSnapshot) return;

    window.electronAPI.dashboardSnapshot()
      .then((result) => setDashboard(result?.data || { jobs: [], logs_by_job_step: {} }))
      .catch(() => null);

    const timer = setInterval(() => {
      window.electronAPI.dashboardSnapshot()
        .then((result) => setDashboard(result?.data || { jobs: [], logs_by_job_step: {} }))
        .catch(() => null);
    }, 2000);

    return () => clearInterval(timer);
  }, []);

  const handleConnect = React.useCallback(() => {
    // Click on the Offline chip respawns the resolve worker rather than
    // re-sending `cmd: connect` to the existing one. The Python-side
    // DaVinciResolveScript module can cache a failed scriptapp() state in
    // a way that subsequent connect calls in the same process keep failing —
    // killing the worker forces a clean module reload, which is the only
    // recovery short of restarting Resolve itself. The main-process IPC
    // handler resets resolveAutoConnectDone before killing, so the new
    // worker's spawn event auto-fires connect against the fresh process.
    if (!window.electronAPI?.reconnectResolve) {
      appendLog('Reconnect API not available');
      showToast('Couldn’t reconnect to Resolve.', { tone: 'error' });
      return;
    }
    if (reconnectTimerRef.current) return; // already reconnecting
    appendLog('Reconnecting to Resolve…');
    setReconnecting(true);
    showToast('Reconnecting to Resolve…', { duration: 30_000 });
    // If no CONNECTED arrives in 30s, stop waiting and say so.
    reconnectTimerRef.current = setTimeout(() => {
      reconnectTimerRef.current = null;
      setReconnecting(false);
      appendLog('Reconnect: no connection after 30s');
      showToast('Resolve not connected.', { tone: 'warning', detail: 'Make sure Resolve is open, then try again.' });
    }, 30_000);
    window.electronAPI.reconnectResolve()
      .then((res) => {
        if (res?.ok) {
          appendLog('Resolve worker respawned; reattaching…');
        } else {
          appendLog(`Reconnect failed: ${res?.error || 'unknown error'}`);
          finishReconnect();
          showToast('Couldn’t reconnect to Resolve.', { tone: 'error' });
        }
      })
      .catch((err) => {
        appendLog(`Reconnect error: ${err?.error || err}`);
        finishReconnect();
        showToast('Couldn’t reconnect to Resolve.', { tone: 'error' });
      });
  }, [appendLog, finishReconnect, showToast]);

  const handleNewProjectBins = React.useCallback(() => {
    if (!window.leaderpassAPI) {
      appendLog('Leaderpass API not available; cannot create project bins');
      showToast('Couldn’t create bins.', { tone: 'error' });
      return;
    }

    appendLog('Project setup: creating bins…');
    window.leaderpassAPI.call('create_project_bins')
      .then(() => {
        appendLog('Project setup: bins created');
        showToast('Bins created.', { tone: 'success' });
      })
      .catch((err) => {
        // Worker errors are {category, message, details}; never log "[object Object]".
        const raw = err?.error?.message || err?.error || err?.message || 'unknown error';
        appendLog(`Project bin creation error: ${raw}`);
        showToast('Couldn’t create bins.', {
          tone: 'error',
          detail: /no active project/i.test(String(raw)) ? 'Open a project in Resolve first.' : null
        });
      });
  }, [appendLog, showToast]);

  // Slate auto-sequencing — Step 1 (read-only): derive the recording spans of
  // the open multicam timeline from its clip edges and stream them to the
  // console. Precursor to actually cutting per-span sequences; does NOT modify
  // the project. Open the console so the operator can watch the streamed report.
  const handleSlateSpanReport = React.useCallback(() => {
    if (!window.leaderpassAPI) {
      appendLog('Leaderpass API not available; cannot run slate span report');
      showToast('Couldn’t read slate spans.', { tone: 'error' });
      return;
    }
    setConsoleOpen(true);
    appendLog('Slate span report — reading the current timeline…');
    showToast('Reading slate spans…', { duration: 15_000 });
    window.leaderpassAPI.call('slate_span_report')
      .then((res) => {
        const d = res?.data || {};
        const spans = d.spans || [];
        const src = d.mode === 'media_pool'
          ? `bin "${d.bin || '?'}"`
          : `timeline "${d.timeline_name || '?'}" (ref V${d.reference_track ?? '?'})`;
        appendLog(
          `Slate span report: ${spans.length} span(s) from ${src}. ` +
          `See the streamed lines above for per-span source TCs.`
        );
        showToast(`Found ${spans.length} span${spans.length === 1 ? '' : 's'}.`, {
          tone: 'success',
          detail: 'Details are in the Console.'
        });
      })
      // The worker returns `error` as a normalized object {category, message,
      // details}; reach for .message before falling back, so we never log
      // "[object Object]".
      .catch((err) => {
        appendLog(
          `Slate span report error: ${err?.error?.message || err?.error || err?.message || 'unknown error'}`
        );
        showToast('Couldn’t read slate spans.', { tone: 'error', detail: 'Details are in the Console.' });
      });
  }, [appendLog, showToast]);

  const handleLPBaseExport = React.useCallback(() => {
    if (!window.leaderpassAPI) {
      appendLog('Leaderpass API not available; cannot export');
      return;
    }
    // Opens the destination picker; the overlay drives lp_base_export +
    // start_render once the operator has chosen a target folder.
    setExportOpen(true);
  }, [appendLog]);

  // Phase 5c.3 + 5c.5 (2026-06-02): pull LPOS comments → Resolve markers.
  // No project picker, no name match — the main process auto-discovers which
  // LPOS project(s) the current Resolve project's timelines were uploaded to
  // by walking timelineUids through the editorial_links tether. Editor clicks
  // once, system figures out the rest.
  const handlePullComments = React.useCallback(async () => {
    if (!window.lposAPI?.pullComments) {
      appendLog('LPOS API not available — sign in to LPOS in Settings');
      showToast('Sign in to LPOS in Settings first.', { tone: 'warning' });
      return;
    }
    if (!project) {
      appendLog('No active Resolve project — connect to Resolve first');
      showToast('Resolve not connected.', { tone: 'warning' });
      return;
    }
    appendLog(`Pull comments → matching timelines in "${project}" against LPOS uploads…`);
    showToast('Pulling comments…', { duration: 30_000 });

    let res;
    try {
      // null projectId triggers discover mode (server-side fan-out by uid).
      res = await window.lposAPI.pullComments(null, {});
    } catch (err) {
      appendLog(`Pull comments error: ${err?.message || err}`);
      showToast('Couldn’t pull comments.', { tone: 'error', detail: 'Details are in the Console.' });
      return;
    }
    if (!res?.ok) {
      appendLog(`Pull comments failed: ${res?.error || 'unknown'}`);
      showToast('Couldn’t pull comments.', { tone: 'error', detail: 'Details are in the Console.' });
      return;
    }

    const d = res.data || {};
    if (d.message) {
      appendLog(d.message);
      showToast(d.message);
    } else {
      const tlCount = (d.timelines || []).length;
      const projects = Array.isArray(d.involvedProjectNames) ? d.involvedProjectNames : [];
      const projectLabel = projects.length === 0
        ? ''
        : projects.length === 1
          ? ` (LPOS: ${projects[0]})`
          : ` (LPOS: ${projects.length} projects)`;
      appendLog(
        `Pull comments → ${d.totalPlaced || 0} placed, ${d.totalRemoved || 0} removed, ` +
        `${d.totalKept || 0} kept across ${tlCount} timeline${tlCount === 1 ? '' : 's'}${projectLabel}.`
      );
      if (d.flaggedCount > 0) {
        appendLog(`  • Flagged ${d.flaggedCount} timeline${d.flaggedCount === 1 ? '' : 's'} ${d.flagColor || 'Sand'} — sort the bin by Flag in Resolve to find them.`);
      }
      const tlErrors = (d.timelines || []).filter((t) => t.error);
      for (const t of tlErrors) {
        appendLog(`  • ${t.timelineName || t.timelineUid}: ${t.error}`);
      }
      const tlSkipped = (d.timelines || []).filter((t) => Array.isArray(t.skipped) && t.skipped.length);
      for (const t of tlSkipped) {
        appendLog(`  • ${t.timelineName || t.timelineUid}: ${t.skipped.length} marker(s) not placed (see Jobs panel for details)`);
      }

      // Short summary where the user clicked. Placed count always; removed and
      // flagged only when non-zero; problems point at the Jobs panel.
      const placed = d.totalPlaced || 0;
      const parts = [`${placed} marker${placed === 1 ? '' : 's'} placed`];
      if (d.totalRemoved > 0) parts.push(`${d.totalRemoved} removed`);
      if (d.flaggedCount > 0) parts.push(`${d.flaggedCount} timeline${d.flaggedCount === 1 ? '' : 's'} flagged`);
      const problems = tlErrors.length + tlSkipped.length;
      const detail = problems > 0
        ? `${problems} timeline${problems === 1 ? '' : 's'} had problems. See Jobs.`
        : d.flaggedCount > 0
          ? 'Sort the bin by Flag in Resolve to find them.'
          : null;
      showToast(parts.join(' · '), { tone: problems > 0 ? 'warning' : 'success', detail, duration: 6000 });
    }
    if (d.saveError) {
      appendLog(`Pull comments: markers placed, but the report couldn't be saved to Jobs: ${d.saveError}`);
      showToast('Report not saved to Jobs.', { tone: 'error', detail: 'Details are in the Console.', duration: 8000 });
    }
    if (d.jobId) openJobsTo('comments', d.jobId);
  }, [appendLog, project, openJobsTo, showToast]);

  // Cut-through's markers off / on across the open project (they share the timeline with comments).
  const [ctMarkers, setCtMarkers] = React.useState({ hidden: false, running: null });
  const loadCtMarkers = React.useCallback(async () => {
    const res = await window.cutThroughAPI?.markersState?.().catch(() => null);
    if (res?.ok) setCtMarkers({ hidden: res.data.hidden, running: res.data.running });
  }, []);
  React.useEffect(() => {
    if (connected && project) loadCtMarkers();
    else setCtMarkers({ hidden: false, running: null });
  }, [connected, project, loadCtMarkers]);
  React.useEffect(() => window.cutThroughAPI?.onMarkersProgress?.((running) => {
    setCtMarkers((prev) => ({ ...prev, running }));
  }), []);
  const handleToggleCtMarkers = React.useCallback(async () => {
    const hide = !ctMarkers.hidden;
    const res = await window.cutThroughAPI.setMarkersHidden(hide).catch((err) => ({ ok: false, error: err?.message }));
    await loadCtMarkers();
    if (!res?.ok) {
      appendLog(`Cut-through markers: ${res?.error || 'unknown error'}`);
      showToast(`Couldn’t ${hide ? 'hide' : 'show'} every marker.`, { tone: 'error', detail: 'Details are in the Console.' });
      return;
    }
    const d = res.data;
    const n = hide ? d.hidden : d.shown;
    const detail = [
      d.dropped ? `${d.dropped} left out: their footage was cut.` : '',
      d.failed ? `${d.failed} couldn’t be ${hide ? 'hidden' : 'put back'}.` : ''
    ].filter(Boolean).join(' ') || null;
    showToast(n || detail
      ? `${n} cut-through marker${n === 1 ? '' : 's'} ${hide ? 'hidden' : 'shown'}`
      : 'No cut-through markers in this project.', { tone: d.failed ? 'warning' : n ? 'success' : undefined, detail, duration: 6000 });
  }, [ctMarkers.hidden, loadCtMarkers, appendLog, showToast]);

  const handleSpellcheck = React.useCallback(() => {
    if (!window.leaderpassAPI) {
      appendLog('Leaderpass API not available; cannot run spellcheck');
      return;
    }

    const misspell = window.spellcheckAPI?.misspellings;
    // Capture the Resolve context at the moment the user kicks off the scan.
    // This pins the resulting run to a specific project/timeline so later
    // resolution actions can refuse to apply against a different project.
    const scopeProject  = project;
    const scopeTimeline = timeline;
    appendLog(`Spellcheck started — project=${scopeProject || '?'} / timeline=${scopeTimeline || '?'}`);

    window.leaderpassAPI.call('spellcheck').then(async (res) => {
      const clips = (res.data && res.data.items) || [];
      const resultItems = [];

      for (const [clipIdx, entry] of clips.entries()) {
        const result = misspell
          ? await misspell(entry.text)
          : { misspelled: [] };

        for (const [wordIdx, word] of (result.misspelled || []).entries()) {
          resultItems.push({
            key: `${clipIdx}_${wordIdx}_${word}`,
            data: {
              word,
              clipText:    entry.text,
              track:       entry.track       ?? null,
              tool:        entry.tool        ?? null,
              timecode:    entry.timecode    ?? null,
              start_frame: entry.start_frame ?? null,
              tool_name:   entry.tool_name   ?? null
            }
          });
        }
      }

      appendLog(`Spellcheck complete — ${resultItems.length} issue(s) found`);

      // Always register a result run, even when nothing was found — the editor
      // needs proof the scan happened. With zero items the JobPanel row shows
      // "✓ No issues" without a Review button (handled in JobPanel.jsx); with
      // ≥1 items it opens the review overlay immediately as before.
      const runId = crypto.randomUUID();
      await window.resultsAPI?.init(runId, 'spellcheck', 'Spellcheck', resultItems, {
        projectName:  scopeProject  || null,
        timelineName: scopeTimeline || null
      }).catch(() => {});
      if (resultItems.length > 0) {
        setActiveResultJobId(runId);
      } else {
        // Nothing to review: say so where the user clicked (the run is still
        // recorded in Jobs → Spellcheck as "No issues").
        showToast('No spelling issues found.', { tone: 'success' });
      }

    }).catch((err) => appendLog(`Spellcheck error: ${err?.error || err}`));
  }, [appendLog, project, timeline, showToast]);

  const handleSaveSettings = React.useCallback(() => {
    if (!window.electronAPI?.updatePreferences) return;
    window.electronAPI.updatePreferences({
      displayName: settingsDraft.displayName,
      lposBaseUrl: settingsDraft.lposUrl,
      atemFtpHost: settingsDraft.atemHost,
      useSystemPython: settingsDraft.useSystemPython,
      markRangeHotkey: settingsDraft.markRangeHotkey,
      markRangeSeconds: Number(settingsDraft.markRangeSeconds) > 0 ? Number(settingsDraft.markRangeSeconds) : 10
    }).then((res) => {
      setMarkRangeError(res?.markRange && !res.markRange.ok ? res.markRange.error : '');
      setLposUrl(settingsDraft.lposUrl);
      setLposStatus('unconfigured');        // will re-check on next poll cycle
      setSettingsSaved(true);
      setTimeout(() => setSettingsSaved(false), 2000);
    }).catch(() => null);
  }, [settingsDraft]);

  // Task rows per page. label = row title; actionLabel = a short verb on the
  // button (never the title repeated). Slate Spans moved to Settings →
  // Advanced (2026-10-02) until per-span sequences ship.
  const workspaceConfig = React.useMemo(() => ({
    '/prep': {
      tasks: [
        {
          key: 'atem-ingest',
          label: 'ATEM footage',
          description: 'Copy ISO recordings from the ATEM.',
          actionLabel: 'Browse',
          onClick: () => setAtemIngestOpen(true),
          requiresResolve: false,
          comingSoon: false
        },
        {
          key: 'card-ingest',
          label: 'Camera cards',
          description: 'Copy media from camera cards to the NAS.',
          actionLabel: 'Open',
          onClick: () => setCardIngestOpen(true),
          requiresResolve: false,
          comingSoon: false
        },
        {
          key: 'project-setup',
          label: 'Project setup',
          description: 'Create the standard bins in Resolve.',
          actionLabel: 'Create bins',
          onClick: handleNewProjectBins,
          requiresResolve: true
        },
        {
          key: 'create-multicam',
          label: 'Create multicam',
          description: 'Build a multicam from a bin.',
          actionLabel: 'Create',
          onClick: () => setCreateMulticamOpen(true),
          requiresResolve: true
        },
        // B2 Backup Manager task card removed 2026-05-27 — see LPOS /settings/storage.
      ]
    },
    '/edit': {
      tasks: [
        {
          key: 'spellcheck',
          label: 'Spellcheck',
          description: 'Check timeline text for misspellings.',
          actionLabel: 'Run',
          onClick: handleSpellcheck,
          requiresResolve: true
        },
        {
          // Phase 5c.4 (2026-06-02): LPOS comments → Resolve markers.
          // Matches the current Resolve project to its LPOS counterpart by
          // name, then fans across every editpanel-uploaded timeline,
          // placing Blue markers for unresolved comments and removing
          // markers whose comments are now resolved upstream.
          key: 'pull-comments',
          label: 'Pull comments',
          description: 'Add review comments as markers.',
          actionLabel: 'Pull',
          onClick: handlePullComments,
          requiresResolve: true
        },
        {
          key: 'ct-markers',
          label: 'Cut-through markers',
          description: ctMarkers.hidden ? 'Hidden in this project.' : 'Hide them to see only comments.',
          actionLabel: ctMarkers.running
            ? `${ctMarkers.running.action === 'hide' ? 'Hiding' : 'Showing'}${ctMarkers.running.total ? ` ${ctMarkers.running.done}/${ctMarkers.running.total}` : '…'}`
            : ctMarkers.hidden ? 'Show' : 'Hide',
          onClick: handleToggleCtMarkers,
          busy: Boolean(ctMarkers.running),
          requiresResolve: true
        },
        {
          // 2026-06-24: open every timeline in a chosen bin, one at a time,
          // with a settle between each (OpenSequencesOverlay).
          key: 'open-sequences',
          label: 'Open sequences',
          description: 'Open every sequence in a bin.',
          actionLabel: 'Open',
          onClick: () => setOpenSeqOpen(true),
          requiresResolve: true
        },
        {
          // Cut-through (beta), 2026-11-05: day multicam → AI rough cuts.
          key: 'cut-through',
          label: 'Cut-through (beta)',
          description: 'Rough cuts from a day multicam.',
          actionLabel: 'Open',
          onClick: () => navigateTo('/cut-through'),
          requiresResolve: false
        },
        {
          // Graphics: callouts and slides as Remotion overlays.
          key: 'graphics',
          label: 'Graphics',
          description: 'Design and batch render overlays.',
          actionLabel: 'Open',
          onClick: () => navigateTo('/graphics'),
          requiresResolve: false
        }
      ]
    },
    '/deliver': {
      tasks: [
        {
          key: 'deliver-export',
          label: 'Export',
          description: 'Export timelines from Resolve.',
          actionLabel: 'Export',
          onClick: handleLPBaseExport,
          requiresResolve: true
        },
        {
          // Was "Platform Status / Refresh Status", which refreshed data shown
          // nowhere. Now refreshes the snapshot and opens the Jobs panel.
          key: 'jobs',
          label: 'Jobs',
          description: 'See running and recent jobs.',
          actionLabel: 'Open',
          onClick: () => {
            window.electronAPI?.dashboardSnapshot?.().then((result) => {
              setDashboard(result?.data || { jobs: [], logs_by_job_step: {} });
            }).catch(() => null);
            openJobsTo('all');
          },
          requiresResolve: false
        }
      ]
    }
  }), [handleLPBaseExport, handleNewProjectBins, handleSpellcheck, handlePullComments, handleToggleCtMarkers, ctMarkers]);

  // Cut-through runs in the main process, so the Jobs pill can follow it from any page.
  React.useEffect(() => {
    const api = window.cutThroughAPI;
    if (!api) return undefined;
    const apply = (ct) => {
      const next = cutThroughRunOf(ct);
      setCutThroughRun((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    api.getState().then((res) => { if (res?.ok !== false) apply(res?.data ?? res); }).catch(() => {});
    return api.onUpdate(apply);
  }, []);

  // Card ingest also runs in the main process: the Jobs pill and row follow it
  // with the overlay closed, and a toast says when it finishes.
  const cardIngestOpenRef = React.useRef(false);
  cardIngestOpenRef.current = cardIngestOpen;
  React.useEffect(() => {
    const api = window.cardIngestAPI;
    if (!api) return undefined;
    let lastState = null;
    const apply = (snap) => {
      const next = cardRunOf(snap);
      if (lastState === 'running' && next && next.state !== 'running' && !cardIngestOpenRef.current) {
        showToast(`Card ingest ${next.state === 'canceled' ? 'canceled' : 'finished'}`, {
          tone: next.state === 'canceled' || next.failed ? 'warning' : 'success',
          detail: cardRunResultText(next),
          duration: 8000
        });
      }
      lastState = next ? next.state : null;
      setCardRun((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    api.snapshot().then((res) => apply(res?.data || null)).catch(() => {});
    return api.onUpdate(apply);
  }, [showToast]);

  // ATEM ingest runs in the main process too: the Jobs pill and row follow it
  // with the overlay closed, and a toast says when it finishes.
  const atemIngestOpenRef = React.useRef(false);
  atemIngestOpenRef.current = atemIngestOpen;
  React.useEffect(() => {
    const api = window.atemAPI;
    if (!api?.snapshot) return undefined;
    let lastState = null;
    const apply = (snap) => {
      const next = atemRunOf(snap);
      if (lastState === 'running' && next && next.state !== 'running' && !atemIngestOpenRef.current) {
        showToast(`ATEM ingest ${next.state === 'canceled' ? 'canceled' : next.state === 'failed' ? 'failed' : 'finished'}`, {
          tone: next.state === 'done' && !next.failed ? 'success' : next.state === 'failed' ? 'error' : 'warning',
          detail: `${next.ok} of ${next.total} file${next.total !== 1 ? 's' : ''} ingested.`,
          duration: 8000
        });
      }
      lastState = next ? next.state : null;
      setAtemRun((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    api.snapshot().then((res) => apply(res?.data || null)).catch(() => {});
    return api.onUpdate(apply);
  }, [showToast]);

  // The ATEM import into Resolve waits (overlay open or closed) until the
  // project that was open at Start is open again; main runs it once.
  React.useEffect(() => {
    if (!atemRun || !atemRun.importWanted || atemRun.importState !== 'idle') return;
    if (!connected || (atemRun.importTarget && project !== atemRun.importTarget)) return;
    window.atemAPI?.runImport?.().catch(() => {});
  }, [atemRun, connected, project]);

  const currentWorkspace = workspaceConfig[route];

  function renderStatusBar() {
    const runningJobs = dashboard.jobs.filter(j => j.state === 'running');
    const runningJob  = runningJobs[0] ?? null;
    const exportRendering = activeExport && activeExport.state === 'rendering';
    const exportUploading = activeExport && activeExport.state === 'uploading';
    const exportQueued    = activeExport && activeExport.state === 'queued';
    const exportRunning = exportRendering || exportUploading;
    const cardRunning = cardRun && cardRun.state === 'running';
    const atemRunning = atemRun && atemRun.state === 'running';
    const showBusy = Boolean(runningJob) || exportRunning || Boolean(cutThroughRun) || cardRunning || atemRunning;
    const showAdvisory = Boolean(resolveAdvisory) &&
      !connected &&
      resolveAdvisory.code !== dismissedAdvisoryCode;
    // Readable job name only; never the raw preset/recipe id.
    const runningJobLabel = runningJob
      ? `${runningJob.label || runningJob.name || 'Job'}${runningJob.steps_total > 0 ? ` ${runningJob.steps_done}/${runningJob.steps_total}` : ''}`
      : '';
    // Advisory: title plus at most one line on screen. The full body + hint
    // are already in the Console (main.js logs them) and in the tooltip.
    const advisoryTooltip = showAdvisory
      ? [resolveAdvisory.body, resolveAdvisory.hint].filter(Boolean).join('\n\n')
      : '';

    return (
      <React.Fragment>
        {/* Sticky Resolve advisory banner — sits just above the status bar.
            Surfaces actionable failure modes (external scripting disabled,
            crash loop, duplicate Resolve process) that would otherwise only
            appear as WORKER_UNAVAILABLE scrolling past in the console. Some
            advisories have a title only (empty body). */}
        {showAdvisory && (
          <div className="resolve-advisory" role="alert">
            <div className="resolve-advisory-body" title={advisoryTooltip || undefined}>
              <div className="resolve-advisory-title">{resolveAdvisory.title}</div>
              {resolveAdvisory.body && (
                <div className="resolve-advisory-text">{resolveAdvisory.body}</div>
              )}
            </div>
            <div className="resolve-advisory-actions">
              <button
                type="button"
                className="btn small"
                onClick={handleConnect}
                disabled={reconnecting}
              >
                {reconnecting ? 'Reconnecting…' : 'Reconnect'}
              </button>
              <button
                type="button"
                className="btn small ghost"
                onClick={() => setDismissedAdvisoryCode(resolveAdvisory.code)}
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Toast — one transient result message, bottom-left above the status
            bar (bumped above the advisory banner when that's showing). */}
        <div className={`app-toast-region${showAdvisory ? ' above-advisory' : ''}`} aria-live="polite">
          {toast && (
            <div key={toast.id} className={`app-toast is-${toast.tone}`} onClick={dismissToast}>
              <span className="app-toast-text">{toast.text}</span>
              {toast.detail && <span className="app-toast-detail">{toast.detail}</span>}
            </div>
          )}
        </div>

        {/* Floating Jobs pill — bottom-right, above status bar */}
        <div className="floating-jobs-area">
          <button
            className={`floating-jobs-btn${showBusy ? ' running' : ''}`}
            onClick={() => setJobPanelOpen(prev => !prev)}
          >
            {showBusy && <span className="status-bar-spinner" />}
            <span className="floating-jobs-label">
              {exportUploading
                ? `Uploading ${activeExport.uploadPercent ?? 0}%`
                : exportRendering
                ? `Exporting ${activeExport.percent ?? 0}%`
                : runningJob
                ? runningJobLabel
                : cutThroughRun
                ? `Cut-through: ${cutThroughRun.step}${cutThroughRun.pct != null ? ` ${cutThroughRun.pct}%` : ''}`
                : cardRunning
                ? `Cards ${cardRun.paused ? 'paused' : `${cardRun.pct}%`}`
                : atemRunning
                ? `ATEM ${atemRun.paused ? 'paused' : `${atemRun.pct}%`}`
                : exportQueued
                ? 'Export queued'
                : 'Jobs'}
            </span>
          </button>
        </div>

        <footer className="status-bar">
          {/* Left: Resolve. "Connected" only when there's no project to show. */}
          <div className="status-bar-group">
            <span className={`status-dot ${connected ? 'ok' : 'bad'}`} />
            <span className="status-bar-label">Resolve</span>
            {connected ? (
              <>
                {!project && <span className="status-bar-chip ok">Connected</span>}
                {project && (
                  <button type="button" className="status-bar-chip status-bar-chip-btn" onClick={() => setProjectLinkOpen(true)}
                    title={projectLinks.length ? `LPOS: ${projectLinks.map((p) => p.name).join(', ')}` : 'Link to LPOS projects'}>
                    {project}
                  </button>
                )}
                {project && lposStatus === 'ok' && (
                  <span className="status-bar-chip dim">{projectLinks.length ? projectLinks.map((p) => p.name).join(' · ') : 'Not linked'}</span>
                )}
                {timeline && <span className="status-bar-chip dim">{timeline}</span>}
              </>
            ) : (
              <button
                type="button"
                className="status-bar-chip bad status-bar-chip-btn"
                onClick={handleConnect}
                disabled={reconnecting}
              >
                {reconnecting ? 'Reconnecting…' : 'Offline · Reconnect'}
              </button>
            )}
          </div>

          <div className="status-bar-divider" />

          {/* LPOS. Signed out → a "Sign in" chip that opens Settings. */}
          <div className="status-bar-group">
            <span className={`status-dot ${lposStatus === 'ok' ? 'ok' : lposStatus === 'error' ? 'bad' : 'neutral'}`} />
            <span className="status-bar-label">LPOS</span>
            {lposStatus === 'ok' && <span className="status-bar-chip ok">Connected</span>}
            {lposStatus === 'error' && <span className="status-bar-chip bad">Unreachable</span>}
            {lposStatus === 'signed-out' && (
              <button
                type="button"
                className="status-bar-chip accent status-bar-chip-btn"
                onClick={() => navigateTo('/settings')}
              >
                Sign in
              </button>
            )}
            {lposStatus === 'unconfigured' && <span className="status-bar-chip">{lposUrl ? 'Connecting…' : 'Not configured'}</span>}
          </div>

          {/* Right: other busy machines, Feedback + Console toggles */}
          <div className="status-bar-right">
            {busyPeers.length > 0 && (
              <button
                type="button"
                className="status-bar-console-btn status-bar-peers-btn"
                onClick={() => openJobsTo('all', null, 'peers')}
                title={busyPeers.map(p => `${p.displayName}${p.resolveProject ? ` · ${p.resolveProject}` : ''}`).join('\n')}
              >
                <span className="status-bar-spinner" />
                {busyPeers.length} busy
              </button>
            )}
            <button
              type="button"
              className="status-bar-console-btn status-bar-feedback-btn"
              onClick={() => setFeedbackOpen(true)}
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" aria-hidden="true">
                <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
              </svg>
              Feedback
            </button>
            <button
              type="button"
              className={`status-bar-console-btn${consoleOpen ? ' is-active' : ''}`}
              aria-pressed={consoleOpen}
              onClick={() => setConsoleOpen(v => !v)}
            >
              Console
            </button>
          </div>
        </footer>
      </React.Fragment>
    );
  }

  function renderWorkspacePage() {
    if (!currentWorkspace) return null;

    return (
      <div className="app-inner">
        <HoverNav route={route} onNavigate={navigateTo} />

        <main className="app-content">
          <div className="task-grid">
            {currentWorkspace.tasks.map((task) => {
              const disabled = (task.requiresResolve && !connected) || task.comingSoon || task.busy;
              return (
                <article
                  key={task.key}
                  className={`task-card${task.comingSoon ? ' soon' : ''}`}
                >
                  <h3 className="task-card-title">{task.label}</h3>
                  <p className="task-card-desc">{task.description}</p>
                  <button
                    type="button"
                    className="btn"
                    disabled={disabled}
                    onClick={() => { if (!task.comingSoon) task.onClick(); }}
                  >
                    {task.actionLabel}
                  </button>
                </article>
              );
            })}
          </div>

          {/* Phase 3.5 — Exports history on the Delivery page only. The divider
              button keeps the page silhouette unchanged when collapsed; expand
              to browse every render (editpanel-queued + reconciled orphans).
              focusToken lets the Jobs-tab pill (above) snap the panel open +
              filter to Unassigned in one motion. */}
          {route === '/prep' && <IngestHistoryPanel />}
          {route === '/deliver' && <ExportsPanel focusToken={exportsFocusToken} focusFilter={exportsFocusFilter} resolveProject={project} />}
        </main>
      </div>
    );
  }

  function renderCutThroughPage() {
    return (
      <div className="app-inner">
        <HoverNav route="/edit" onNavigate={navigateTo} />
        <main className="app-content">
          <CutThroughPageMemo connected={connected} />
        </main>
      </div>
    );
  }

  function renderGraphicsPage() {
    return (
      <div className="app-inner">
        <HoverNav route="/edit" onNavigate={navigateTo} />
        <main className="app-content">
          <GraphicsPage connected={connected} />
        </main>
      </div>
    );
  }

  function renderSettingsPage() {
    // "Save before signing in." only when the address was edited but not saved.
    const lposUrlUnsaved = settingsDraft.lposUrl !== lposUrl;
    return (
      <div className="app-inner">
        <HoverNav route={route} onNavigate={navigateTo} />

        <main className="app-content">
          <div className="page-stack settings-stack">
            <section className="panel settings-section">
              <h2 className="section-title">This machine</h2>
              <div className="settings-field">
                <label className="settings-label" htmlFor="display-name">Display name</label>
                {/* Blank = the machine hostname is shown on the LPOS workstation page. */}
                <input
                  id="display-name"
                  type="text"
                  className="settings-input"
                  placeholder="Uses this computer’s name if blank"
                  value={settingsDraft.displayName}
                  onChange={(e) => setSettingsDraft((prev) => ({ ...prev, displayName: e.target.value }))}
                />
              </div>
            </section>

            <section className="panel settings-section">
              <h2 className="section-title">LPOS</h2>
              <div className="settings-field">
                <label className="settings-label" htmlFor="lpos-url">Address</label>
                <input
                  id="lpos-url"
                  type="text"
                  className="settings-input"
                  placeholder="https://your-lpos-instance.com"
                  value={settingsDraft.lposUrl}
                  onChange={(e) => setSettingsDraft((prev) => ({ ...prev, lposUrl: e.target.value }))}
                />
              </div>

              {/* Sign-in is bound to whichever address was saved when signing in;
                  revoke devices from LPOS Settings → Connected EditPanel devices. */}
              <div className="settings-field">
                {epUserEmail ? (
                  <>
                    <p className="settings-signed-in">
                      Signed in as <strong>{epUserEmail}</strong>
                      {epMachineName ? <> on <strong>{epMachineName}</strong></> : null}.
                    </p>
                    <button
                      type="button"
                      className="btn ghost settings-inline-btn"
                      onClick={handleSignout}
                    >
                      Sign out
                    </button>
                  </>
                ) : (
                  <>
                    <button
                      type="button"
                      className="btn ghost settings-inline-btn"
                      onClick={handleSigninStart}
                      disabled={signinBusy}
                    >
                      {signinBusy ? 'Waiting for browser…' : 'Sign in'}
                    </button>
                    {lposUrlUnsaved && !signinBusy && (
                      <p className="hint">Save before signing in.</p>
                    )}
                  </>
                )}
                {signinMessage && (
                  <p className={signinMessage.tone === 'error' ? 'error-text' : 'hint'}>
                    {signinMessage.text}
                  </p>
                )}
              </div>
            </section>

            <section className="panel settings-section">
              <h2 className="section-title">Mark range</h2>
              <div className="settings-field">
                <label className="settings-label" htmlFor="mark-range-hotkey">Shortcut</label>
                <input
                  id="mark-range-hotkey"
                  type="text"
                  readOnly
                  className="settings-input"
                  placeholder="Press keys"
                  value={settingsDraft.markRangeHotkey}
                  onKeyDown={(e) => {
                    e.preventDefault();
                    if (e.key === 'Tab') return;
                    if ((e.key === 'Backspace' || e.key === 'Delete') && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                      setSettingsDraft((prev) => ({ ...prev, markRangeHotkey: '' }));
                      return;
                    }
                    const acc = keyEventToAccelerator(e);
                    if (acc) setSettingsDraft((prev) => ({ ...prev, markRangeHotkey: acc }));
                  }}
                />
              </div>
              <div className="settings-field">
                <label className="settings-label" htmlFor="mark-range-seconds">Length (seconds)</label>
                <input
                  id="mark-range-seconds"
                  type="number"
                  min="0.1"
                  step="any"
                  className="settings-input"
                  value={settingsDraft.markRangeSeconds}
                  onChange={(e) => setSettingsDraft((prev) => ({ ...prev, markRangeSeconds: e.target.value }))}
                />
              </div>
              {markRangeError && <p className="error-text">{markRangeError}</p>}
            </section>

            <section className="panel settings-section">
              <h2 className="section-title">ATEM</h2>
              <div className="settings-field">
                <label className="settings-label" htmlFor="atem-host">ATEM address</label>
                <input
                  id="atem-host"
                  type="text"
                  className="settings-input"
                  placeholder="172.20.10.241"
                  value={settingsDraft.atemHost}
                  onChange={(e) => setSettingsDraft((prev) => ({ ...prev, atemHost: e.target.value }))}
                />
              </div>
            </section>

            <section className="panel settings-section">
              {/* Words here are never flagged during a spellcheck. */}
              <h2 className="section-title">Spellcheck dictionary</h2>
              <div className="settings-field">
                <label className="settings-label" htmlFor="allowlist-word">Add a word</label>
                <div className="allowlist-add-row">
                  <input
                    id="allowlist-word"
                    type="text"
                    className="settings-input"
                    placeholder="e.g. LeaderPass"
                    value={allowlistDraft}
                    onChange={(e) => setAllowlistDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); handleAddAllowWord(); } }}
                  />
                  <button type="button" className="btn ghost" onClick={handleAddAllowWord} disabled={!allowlistDraft.trim()}>
                    Add
                  </button>
                </div>
                {allowlistError && (
                  <p className="error-text">{allowlistError}</p>
                )}
              </div>
              <div className="settings-field">
                <label className="settings-label">Words ({allowlist.length})</label>
                {allowlist.length ? (
                  <div className="allowlist-chips">
                    {allowlist.map((word) => (
                      <span key={word} className="allowlist-chip">
                        {word}
                        <button
                          type="button"
                          className="allowlist-chip-remove"
                          aria-label={`Remove ${word}`}
                          title={`Remove "${word}"`}
                          onClick={() => handleRemoveAllowWord(word)}
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>
                ) : (
                  <p className="hint">No words yet. You can also right-click words during spellcheck.</p>
                )}
              </div>
            </section>

            {/* Advanced (collapsed): rarely-needed machine settings and the
                read-only Slate spans developer check (moved from the Edit page
                2026-10-02 until per-span sequences ship). */}
            <section className="panel settings-section settings-advanced">
              <button
                type="button"
                className="settings-disclosure"
                aria-expanded={advancedOpen}
                onClick={() => setAdvancedOpen((v) => !v)}
              >
                <span className="section-title">Advanced</span>
                <svg className="settings-disclosure-chevron" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="6 9 12 15 18 9" />
                </svg>
              </button>

              {advancedOpen && (
                <>
                  {/* Python interpreter. Default (unchecked) = bundled Python 3.10.
                      Check only when the installed Resolve's fusionscript.dll was
                      built for a different Python (symptom: immediate Windows
                      access violation on connect). */}
                  <div className="settings-field">
                    <label className="settings-label settings-check">
                      <input
                        type="checkbox"
                        checked={settingsDraft.useSystemPython}
                        onChange={(e) => setSettingsDraft((prev) => ({ ...prev, useSystemPython: e.target.checked }))}
                      />
                      Use system Python instead of the bundled one
                    </label>
                    <p className="hint">Only if Resolve crashes on connect. Restart required.</p>
                  </div>

                  <div className="settings-field">
                    <label className="settings-label">Slate spans</label>
                    <button
                      type="button"
                      className="btn ghost settings-inline-btn"
                      onClick={handleSlateSpanReport}
                      disabled={!connected}
                      title="List the recording spans of the open multicam timeline in the Console."
                    >
                      Report spans
                    </button>
                    {!connected && <p className="hint">Resolve not connected.</p>}
                  </div>
                </>
              )}
            </section>

            <div className="settings-actions">
              <button type="button" className="btn" onClick={handleSaveSettings}>
                {settingsSaved ? 'Saved' : 'Save settings'}
              </button>
              <button
                type="button"
                className="btn ghost"
                onClick={() => window.electronAPI?.quit?.()}
              >
                Quit EditPanel
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  function renderHomePage() {
    return (
      <div className="app-home">
        <button
          type="button"
          className="home-settings-btn"
          aria-label="Settings"
          onClick={() => navigateTo('/settings')}
        >
          <GearIcon />
        </button>
        <div className="home-hero">
          <div className="home-brand">
            <h1 className="home-title">EditPanel</h1>
          </div>

          <div className="home-tiles">
            <button type="button" className="home-tile" onClick={() => navigateTo('/prep')}>
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
              <span className="home-tile-label">Prep</span>
            </button>
            <button type="button" className="home-tile" onClick={() => navigateTo('/edit')}>
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M12 20h9" />
                <path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z" />
              </svg>
              <span className="home-tile-label">Edit</span>
            </button>
            <button type="button" className="home-tile" onClick={() => navigateTo('/deliver')}>
              <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
              <span className="home-tile-label">Deliver</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  const pageContent = route === '/'
    ? renderHomePage()
    : route === '/settings'
    ? renderSettingsPage()
    : route === '/cut-through'
    ? renderCutThroughPage()
    : route === '/graphics'
    ? renderGraphicsPage()
    : renderWorkspacePage();

  return (
    <div className={`app-shell${anchored ? ' is-anchored' : ''}`}>
      {/* Thin drag strip at the top — lets the user move the frameless window.
          Kept below the overlay z-index so it never blocks overlay headers.
          Hidden while anchored (the .is-anchored modifier styles take care of
          it) so the user can't accidentally pull the panel off its dock. */}
      <div className="window-drag-handle" aria-hidden="true" />
      <WindowControls anchored={anchored} />
      <div key={route} className="page-enter">
        {pageContent}
      </div>
      {renderStatusBar()}
      <JobPanel
        open={jobPanelOpen}
        focusRequest={jobPanelFocus}
        onClose={() => setJobPanelOpen(false)}
        dashboard={dashboard}
        activeExport={activeExport}
        cutThroughRun={cutThroughRun}
        cardRun={cardRun}
        onOpenCardIngest={() => { setJobPanelOpen(false); setCardIngestOpen(true); }}
        atemRun={atemRun}
        onOpenAtemIngest={() => { setJobPanelOpen(false); setAtemIngestOpen(true); }}
        exportVersion={exportVersion}
        resolveProject={project}
        peers={peers}
        onViewResults={(runId) => {
          setJobPanelOpen(false);
          setActiveResultJobId(runId);
        }}
        onReviewExports={(filter) => {
          // Pill click (unassigned) or "See all exports" ('all'): close Jobs,
          // jump to Delivery, ask ExportsPanel to expand + snap its filter via
          // the focus token. The pill passes a click event, hence the guard.
          setExportsFocusFilter(typeof filter === 'string' ? filter : 'unassigned');
          setJobPanelOpen(false);
          navigateTo('/deliver');
          setExportsFocusToken(t => t + 1);
        }}
      />
      {activeResultJobId && (
        <ResultOverlay
          jobId={activeResultJobId}
          onClose={() => setActiveResultJobId(null)}
          resolveProject={project}
          resolveConnected={connected}
        />
      )}
      {atemIngestOpen && (
        <AtemIngestOverlay
          open={atemIngestOpen}
          onClose={() => setAtemIngestOpen(false)}
          atemHost={settingsDraft.atemHost || '172.20.10.241'}
          resolveConnected={connected}
          resolveProject={project}
          onLog={appendLog}
        />
      )}
      {cardIngestOpen && (
        <CardIngestOverlay
          open={cardIngestOpen}
          onClose={() => setCardIngestOpen(false)}
          resolveConnected={connected}
          resolveProject={project}
          onLog={appendLog}
        />
      )}
      {createMulticamOpen && (
        <CreateMulticamOverlay
          open={createMulticamOpen}
          onClose={() => setCreateMulticamOpen(false)}
          connected={connected}
          resolveProject={project}
          onLog={appendLog}
        />
      )}
      {exportOpen && (
        <ExportDeliverOverlay
          open={exportOpen}
          onClose={() => setExportOpen(false)}
          connected={connected}
          resolveProject={project}
          lposReady={lposStatus === 'ok'}
          onLog={appendLog}
          onOpenJobs={() => { setExportOpen(false); openJobsTo('exports'); }}
        />
      )}
      {projectLinkOpen && (
        <ProjectLinkOverlay
          open={projectLinkOpen}
          onClose={() => setProjectLinkOpen(false)}
          resolveProject={project}
          lposReady={lposStatus === 'ok'}
          onLog={appendLog}
          onSaved={setProjectLinks}
        />
      )}
      {openSeqOpen && (
        <OpenSequencesOverlay
          open={openSeqOpen}
          onClose={() => setOpenSeqOpen(false)}
          connected={connected}
          onLog={appendLog}
        />
      )}
      <SlideoutConsole open={consoleOpen} />
      <FeedbackOverlay open={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
    </div>
  );
}

const root = ReactDOM.createRoot(document.getElementById('root'));
root.render(<App />);
