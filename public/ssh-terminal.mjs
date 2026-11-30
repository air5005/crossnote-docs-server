const panel = document.querySelector('#console');
const status = document.querySelector('#status');
const name = document.querySelector('#node-name');
const notice = document.querySelector('#notice');
const copy = document.querySelector('#copy');
const paste = document.querySelector('#paste');
const login = document.querySelector('#login');
const password = document.querySelector('#password');
const reconnect = document.querySelector('#reconnect');

function showStatus(state, message) {
  status.dataset.state = state;
  status.textContent = message;
}

async function start() {
  if (window === window.top || window.parent !== window.top) {
    throw new Error('请在文档库的 SSH 终端标签中打开此节点');
  }
  const node = new URLSearchParams(location.search).get('node');
  if (!node) throw new Error('请从文档库选择一个远程节点');
  const response = await fetch('/target?' + new URLSearchParams({ node }), { cache: 'no-store', credentials: 'omit' });
  if (!response.ok) throw new Error('找不到此远程节点，请刷新文档库');
  const target = await response.json();
  name.textContent = target.name;
  const host = target.host.includes(':') ? '[' + target.host + ']' : target.host;
  document.querySelector('#account').textContent = target.username + '@' + host + ':' + target.port;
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

  let socket;
  let ready = false;
  let cols;
  let rows;

  function setSize() {
    if (cols === terminal.cols && rows === terminal.rows) return;
    if (!ready || socket?.readyState !== WebSocket.OPEN) return;
    cols = terminal.cols;
    rows = terminal.rows;
    socket.send(JSON.stringify({ type: 'resize', cols, rows }));
  }
  terminal.onResize(setSize);
  const observer = new ResizeObserver(() => {
    if (panel.clientWidth && panel.clientHeight) fit.fit();
  });
  observer.observe(panel);

  function askPassword(message = '') {
    const hint = document.querySelector('#login-message');
    hint.textContent = message;
    hint.hidden = !message;
    password.value = '';
    login.hidden = false;
    panel.hidden = true;
    reconnect.hidden = true;
    showStatus('auth', '等待 SSH 认证');
    if (login.clientWidth) password.focus({ preventScroll: true });
  }

  function connect(credentials) {
    login.hidden = true;
    panel.hidden = false;
    notice.hidden = true;
    reconnect.hidden = true;
    terminal.reset();
    if (panel.clientWidth && panel.clientHeight) fit.fit();
    const ws = new WebSocket('ws://' + location.host + '/ws');
    socket = ws;
    ws.binaryType = 'arraybuffer';
    let queuedBytes = 0;
    showStatus('connecting', '正在连接…');

    function end(state, message) {
      if (socket !== ws) return;
      credentials = undefined;
      socket = undefined;
      ready = false;
      paste.disabled = true;
      terminal.options.disableStdin = true;
      ws.close();
      if (state === 'auth') return askPassword(message);
      showStatus(state, message);
      reconnect.hidden = false;
    }

    ws.addEventListener('open', () => {
      cols = terminal.cols;
      rows = terminal.rows;
      ws.send(JSON.stringify({ type: 'open', node, ...credentials, cols, rows }));
      credentials = undefined;
    });
    ws.addEventListener('message', ({ data }) => {
      if (socket !== ws) return;
      if (data instanceof ArrayBuffer) {
        queuedBytes += data.byteLength;
        if (queuedBytes > 8 * 1024 * 1024) return end('error', '输出量超过终端处理速度，会话已关闭');
        const count = data.byteLength;
        terminal.write(new Uint8Array(data), () => { queuedBytes -= count; });
        return;
      }
      const message = JSON.parse(data);
      if (message.type === 'ready') {
        ready = true;
        terminal.options.disableStdin = false;
        paste.disabled = false;
        setSize();
        showStatus('ready', '已连接');
        if (panel.clientWidth) terminal.focus();
      } else if (['exit', 'error', 'auth'].includes(message.type)) {
        end(message.type, message.message || '会话已结束');
      }
    });
    ws.addEventListener('error', () => end('error', '无法连接终端服务'));
    ws.addEventListener('close', () => end('exit', '连接已关闭'));
  }

  function openNode() {
    let session;
    try { session = sessionStorage.getItem('crossnote.ssh.session'); } catch {}
    if (session) connect({ session });
    else askPassword();
  }
  reconnect.addEventListener('click', openNode);
  document.querySelector('#credentials').addEventListener('submit', (event) => {
    event.preventDefault();
    if (socket || !password.value) return;
    const value = password.value;
    password.value = '';
    connect({ password: value });
  });

  terminal.onData((data) => {
    if (!ready || socket?.readyState !== WebSocket.OPEN) return;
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
    socket?.close();
    socket = undefined;
    terminal.dispose();
  }, { once: true });
  openNode();
}

start().catch(error => showStatus('error', error.message || '终端未能加载，请刷新文档库'));
