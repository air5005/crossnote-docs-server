let ticket = location.hash.slice(1);
history.replaceState(null, '', location.pathname);

const panel = document.querySelector('#console');
const status = document.querySelector('#status');
const name = document.querySelector('#node-name');
const notice = document.querySelector('#notice');
const copy = document.querySelector('#copy');
const paste = document.querySelector('#paste');

function showStatus(state, message) {
  status.dataset.state = state;
  status.textContent = message;
}

function start() {
  const terminal = new window.Terminal({
    fontFamily: 'Consolas, "Microsoft YaHei UI", monospace',
    fontSize: 15,
    lineHeight: 1.15,
    cursorBlink: true,
    disableStdin: true,
    scrollback: 5000,
    theme: { background: '#101b1a', foreground: '#e8f2ef', cursor: '#a0ebcd', selectionBackground: '#385e54' },
  });
  const fit = new window.FitAddon.FitAddon();
  terminal.loadAddon(fit);
  // Only display remote output. Shell escape sequences must not alter host UI,
  // open links, or read/write the local clipboard.
  for (const code of [0, 1, 2, 8, 52]) terminal.parser.registerOscHandler(code, () => true);
  terminal.open(panel);
  terminal.textarea.setAttribute('aria-label', '远程终端输入');
  fit.fit();

  const socket = new WebSocket('ws://' + location.host + '/ws');
  socket.binaryType = 'arraybuffer';
  let ready = false;
  let finished = false;
  let cols;
  let rows;
  let queuedBytes = 0;

  function finish(state, message) {
    if (finished) return;
    finished = true;
    ready = false;
    ticket = '';
    paste.disabled = true;
    terminal.options.disableStdin = true;
    showStatus(state, message);
  }

  function setSize() {
    if (cols === terminal.cols && rows === terminal.rows) return;
    if (!ready || socket.readyState !== WebSocket.OPEN) return;
    cols = terminal.cols;
    rows = terminal.rows;
    socket.send(JSON.stringify({ type: 'resize', cols, rows }));
  }
  terminal.onResize(setSize);
  const observer = new ResizeObserver(() => {
    if (panel.clientWidth && panel.clientHeight) fit.fit();
  });
  observer.observe(panel);

  socket.addEventListener('open', () => {
    cols = terminal.cols;
    rows = terminal.rows;
    socket.send(JSON.stringify({ type: 'open', ticket, cols, rows }));
    ticket = '';
  });
  socket.addEventListener('message', ({ data }) => {
    if (finished) return;
    if (data instanceof ArrayBuffer) {
      queuedBytes += data.byteLength;
      if (queuedBytes > 8 * 1024 * 1024) {
        finish('error', '输出量超过终端处理速度，会话已关闭');
        socket.close();
        return;
      }
      const count = data.byteLength;
      terminal.write(new Uint8Array(data), () => { queuedBytes -= count; });
      return;
    }
    const message = JSON.parse(data);
    if (message.type === 'ready') {
      ready = true;
      name.textContent = message.name;
      terminal.options.disableStdin = false;
      paste.disabled = false;
      setSize();
      showStatus('ready', '已连接');
      terminal.focus();
    } else if (message.type === 'exit' || message.type === 'error') {
      finish(message.type, message.message || '会话已结束');
    }
  });
  socket.addEventListener('error', () => finish('error', '无法连接终端服务'));
  socket.addEventListener('close', () => finish('exit', '连接已关闭，可从节点列表重新打开'));

  terminal.onData((data) => {
    if (!ready || socket.readyState !== WebSocket.OPEN) return;
    // Bound UTF-8/JSON frame size on paste, preserving characters at boundaries.
    for (let start = 0; start < data.length;) {
      let end = Math.min(start + 4096, data.length);
      const last = data.charCodeAt(end - 1);
      if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
      socket.send(JSON.stringify({ type: 'input', data: data.slice(start, end) }));
      start = end;
    }
  });

  terminal.onSelectionChange(() => { copy.disabled = !terminal.hasSelection(); });
  async function clipboard(action) {
    notice.hidden = true;
    try {
      if (action === 'copy' && terminal.hasSelection()) {
        await navigator.clipboard.writeText(terminal.getSelection());
      } else if (action === 'paste' && ready) {
        const text = await navigator.clipboard.readText();
        if (text && ready) terminal.paste(text);
      }
    } catch {
      notice.textContent = action === 'paste' ? '剪贴板读取受限，请在终端按 Ctrl+V 粘贴。' : '复制失败，请检查剪贴板权限。';
      notice.hidden = false;
    }
    terminal.focus();
  }
  copy.addEventListener('click', () => clipboard('copy'));
  paste.addEventListener('click', () => clipboard('paste'));
  terminal.attachCustomKeyEventHandler((event) => {
    const key = event.key.toLowerCase();
    if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey || (key !== 'c' && key !== 'v')) return true;
    event.preventDefault();
    if (event.type === 'keydown' && !event.repeat) void clipboard(key === 'c' ? 'copy' : 'paste');
    return false;
  });
  window.addEventListener('pagehide', () => {
    observer.disconnect();
    socket.close();
    terminal.dispose();
  }, { once: true });
}

if (ticket) {
  try {
    start();
  } catch {
    ticket = '';
    showStatus('error', '终端未能加载，请从节点列表重新打开');
  }
} else {
  showStatus('error', '请从管理窗口的节点列表打开终端');
}
