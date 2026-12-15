// The log lives outside React: a busy worker prints many lines a second, and keeping them in App's
// state redrew the whole app (the open page included) for each one, which made the Console slow to open.
const consoleLog = (() => {
  const MAX_LINES = 250;
  let lines = [];
  const listeners = new Set();
  return {
    push(msg) {
      lines.push(`[${new Date().toLocaleTimeString()}] ${msg}`);
      if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES);
      listeners.forEach((fn) => fn());
    },
    text: () => lines.join('\n'),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn); }
  };
})();

const CONSOLE_REDRAW_MS = 250;

const SlideoutConsole = React.memo(function SlideoutConsole({ open }) {
  const [text, setText] = React.useState('');
  const boxRef = React.useRef(null);
  const atEnd = React.useRef(true);          // follow new lines unless scrolled up to read

  React.useEffect(() => {
    if (!open) return undefined;             // closed: nothing is drawn
    let timer = null;
    atEnd.current = true;
    setText(consoleLog.text());
    const stop = consoleLog.subscribe(() => {
      if (!timer) timer = setTimeout(() => { timer = null; setText(consoleLog.text()); }, CONSOLE_REDRAW_MS);
    });
    return () => { stop(); clearTimeout(timer); };
  }, [open]);

  React.useLayoutEffect(() => {
    const box = boxRef.current;
    if (open && box && atEnd.current) box.scrollTop = box.scrollHeight;
  }, [text, open]);

  const onScroll = (e) => {
    const b = e.currentTarget;
    atEnd.current = b.scrollHeight - b.scrollTop - b.clientHeight < 24;
  };

  return (
    <div className={`slideout-console ${open ? 'open' : ''}`}>
      <div className="console-content" ref={boxRef} onScroll={onScroll}>
        <pre>{text}</pre>
      </div>
    </div>
  );
});
