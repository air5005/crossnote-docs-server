const tree = document.querySelector('#file-tree');
const treeMessage = document.querySelector('#tree-message');
const status = document.querySelector('#status');
const folders = document.querySelector('#folders');
const toggleFolders = document.querySelector('#toggle-folders');
const documentBar = document.querySelector('#document-bar');
const documentName = document.querySelector('#document-name');
const documentLocation = document.querySelector('#document-location');
const documentFormat = document.querySelector('#document-format');
const documentHint = document.querySelector('#document-hint');
const emptyView = document.querySelector('#empty-view');
const viewer = document.querySelector('#view');
const formats = { markdown: 'Markdown', pdf: 'PDF', docx: 'Word' };
const icons = { directory: '›', markdown: 'MD', pdf: 'PDF', docx: 'W' };
const extensions = new Map([
  ['md', 'markdown'], ['markdown', 'markdown'], ['mdx', 'markdown'],
  ['pdf', 'pdf'], ['docx', 'docx'],
]);
const expandedFolders = new Set();
const entriesByPath = new Map();
let current;
let treeRequest;
let eventsConnected = false;

function setStatus(message, kind = '') {
  status.textContent = message;
  status.dataset.kind = kind;
  status.title = message;
}

function showFolders(open) {
  folders.classList.toggle('is-open', open);
  toggleFolders.setAttribute('aria-expanded', String(open));
}

function urlFor(route, path) {
  return `${route}?${new URLSearchParams({ path })}`;
}

async function checkResponse(response) {
  if (response.ok) return response;
  const detail = await response.json().catch(() => null);
  throw new Error(typeof detail?.error === 'string' ? detail.error : `HTTP ${response.status}`);
}

function treeRow(entry) {
  entriesByPath.set(entry.path, entry);
  const item = document.createElement('li');
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tree-row';
  button.title = entry.name;
  button.dataset.path = entry.path;
  const icon = document.createElement('span');
  icon.className = 'tree-icon';
  icon.dataset.type = entry.type;
  icon.textContent = icons[entry.type];
  icon.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'file-name';
  name.textContent = entry.name;
  button.append(icon, name);
  item.append(button);

  if (entry.type === 'directory') {
    const children = document.createElement('ul');
    const open = expandedFolders.has(entry.path);
    children.className = 'file-list';
    children.hidden = !open;
    button.setAttribute('aria-expanded', String(open));
    button.addEventListener('click', () => {
      children.hidden = !children.hidden;
      button.setAttribute('aria-expanded', String(!children.hidden));
      if (children.hidden) {
        expandedFolders.delete(entry.path);
      } else {
        expandedFolders.add(entry.path);
        if (!children.dataset.loaded && children.getAttribute('aria-busy') !== 'true') {
          void loadTree(entry.path, children, treeRequest.signal);
        }
      }
    });
    item.append(children);
    if (open) void loadTree(entry.path, children, treeRequest.signal);
  } else {
    if (entry.path === current?.entry.path) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => openDocument(entry));
  }
  return item;
}

function directoryMessage(container, message) {
  const item = document.createElement('li');
  item.className = 'tree-message';
  item.textContent = message;
  container.replaceChildren(item);
}

async function loadTree(path, container, signal) {
  const isRoot = path === '';
  container.setAttribute('aria-busy', 'true');
  if (!isRoot) directoryMessage(container, '正在读取…');
  try {
    const response = await checkResponse(await fetch(urlFor('/api/tree', path), { signal }));
    const { entries } = await response.json();
    if (signal.aborted) return;
    const supportedEntries = entries.filter((entry) => Object.hasOwn(icons, entry.type));
    container.replaceChildren(...supportedEntries.map(treeRow));
    container.dataset.loaded = 'true';
    if (isRoot) {
      treeMessage.textContent = '此目录没有 Markdown、PDF 或 DOCX 文件。';
      treeMessage.hidden = supportedEntries.length > 0;
    } else if (!supportedEntries.length) {
      directoryMessage(container, '没有可查看的文件。');
    }
  } catch (error) {
    if (signal.aborted) return;
    if (isRoot) {
      treeMessage.hidden = false;
      treeMessage.textContent = `无法读取目录。${error.message}`;
    } else {
      directoryMessage(container, '无法读取。关闭后展开可重试。');
    }
  } finally {
    if (!signal.aborted) container.setAttribute('aria-busy', 'false');
  }
}

function refreshTree() {
  treeRequest?.abort();
  treeRequest = new AbortController();
  entriesByPath.clear();
  const rootList = document.createElement('ul');
  rootList.className = 'file-list';
  tree.replaceChildren(rootList);
  tree.setAttribute('aria-busy', 'false');
  treeMessage.textContent = '正在读取目录…';
  treeMessage.hidden = false;
  void loadTree('', rootList, treeRequest.signal);
}

function openDocument(entry) {
  if (!Object.hasOwn(formats, entry.type)) return;
  if (current?.entry.path === entry.path) {
    showFolders(false);
    return;
  }
  current?.request.abort();
  const frame = document.createElement('iframe');
  frame.className = 'document-frame';
  frame.title = `${formats[entry.type]} · ${entry.name}`;
  const view = { entry, frame, request: new AbortController(), absolutePath: entry.absolutePath };
  current = view;

  if (entry.type === 'docx') {
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = '/docx.html';
  } else {
    frame.src = urlFor(`/view/${entry.type}`, entry.path);
    frame.addEventListener('load', () => {
      if (current === view && (entry.type === 'pdf' || !view.markdownReady)) setStatus('');
    });
  }

  setStatus('正在打开…');
  documentName.textContent = entry.name;
  documentName.title = entry.name;
  documentLocation.textContent = entry.path.substring(0, entry.path.lastIndexOf('/')) || '根目录';
  documentFormat.textContent = formats[entry.type];
  documentHint.hidden = entry.type !== 'markdown';
  documentBar.hidden = false;
  emptyView.hidden = true;
  viewer.replaceChildren(frame);
  for (const row of tree.querySelectorAll('.tree-row[aria-current]')) row.removeAttribute('aria-current');
  const row = [...tree.querySelectorAll('.tree-row')].find((button) => button.dataset.path === entry.path);
  row?.setAttribute('aria-current', 'true');
  showFolders(false);
  documentName.focus({ preventScroll: true });
}

async function postMarkdown(view, command, text) {
  try {
    const payload = command === 'updateMarkdown' ? { command, text } : { command, args: [] };
    await checkResponse(await fetch(urlFor('/api/markdown', view.entry.path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
    if (current === view) setStatus(command === 'updateMarkdown' ? '已保存到原文件' : '');
  } catch (error) {
    if (current === view) setStatus(`${command === 'updateMarkdown' ? '保存失败' : '刷新失败'}。${error.message}`, 'error');
  }
}

async function sendDocx(view) {
  try {
    const response = await checkResponse(await fetch(urlFor('/api/document', view.entry.path), { signal: view.request.signal }));
    const bytes = await response.arrayBuffer();
    if (current !== view) return;
    // A sandboxed iframe has an opaque origin. Send only to the verified frame.
    view.frame.contentWindow.postMessage({ type: 'docx-data', bytes }, '*', [bytes]);
  } catch (error) {
    if (current !== view || view.request.signal.aborted) return;
    setStatus(`无法读取 Word 文件。${error.message}`, 'error');
    view.frame.contentWindow.postMessage({ type: 'docx-error' }, '*');
  }
}

function normalizedFilePath(file) {
  const normalized = file.replaceAll('\\', '/');
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function decodePath(pathname) {
  return pathname.split('/').map((segment) => {
    const decoded = decodeURIComponent(segment);
    if (decoded.includes('/') || decoded.includes('\\')) throw new Error('Invalid path segment');
    return decoded;
  }).join('/');
}

function localLink(view, rawHref) {
  // Crossnote encodes the full href to transport it in clickTagA. Decode that
  // envelope once, then decode only the URL path's individual segments.
  const href = decodeURIComponent(rawHref).replaceAll('\\', '/');
  if (!href || href.startsWith('#')) return;
  const parsed = new URL(href, location.origin);
  if (/^(?:https?:|\/\/)/i.test(href) && ['http:', 'https:'].includes(parsed.protocol) && parsed.origin !== location.origin) {
    window.open(parsed.href, '_blank', 'noopener');
    return;
  }
  let target;
  let base = '';
  if (href.startsWith('/files/') || (parsed.origin === location.origin && parsed.pathname.startsWith('/files/'))) {
    target = decodePath(parsed.pathname.slice('/files/'.length));
  } else if (parsed.protocol === 'file:' || /^[a-z]:\//i.test(href)) {
    let native = decodePath(parsed.pathname);
    if (parsed.protocol !== 'file:') native = href.slice(0, 2) + native;
    else if (parsed.host) native = `//${parsed.host}${native}`;
    else native = native.replace(/^\/(?=[a-z]:\/)/i, '');
    const absolute = view.absolutePath?.replaceAll('\\', '/');
    const root = absolute?.slice(0, absolute.length - view.entry.path.length);
    if (!root || !normalizedFilePath(native).startsWith(normalizedFilePath(root))) return;
    target = native.slice(root.length);
  } else if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) {
    return;
  } else {
    target = decodePath(href.split(/[?#]/, 1)[0]);
    if (!target.startsWith('/')) base = view.entry.path.split('/').slice(0, -1).join('/');
  }
  if (!target) return;
  const segments = [];
  for (const segment of `${base}/${target}`.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      if (!segments.length) return;
      segments.pop();
    } else {
      segments.push(segment);
    }
  }
  const path = segments.join('/');
  const name = segments.at(-1);
  if (!name) return;
  const type = extensions.get(name.includes('.') ? name.split('.').at(-1).toLowerCase() : '');
  if (type) openDocument(entriesByPath.get(path) ?? { name, path, type });
  else window.open(`/files/${segments.map(encodeURIComponent).join('/')}`, '_blank', 'noopener');
}

window.addEventListener('message', (event) => {
  const view = current;
  if (!view || event.source !== view.frame.contentWindow || !event.data || typeof event.data !== 'object') return;
  if (view.entry.type === 'docx' && event.origin === 'null') {
    if (event.data.type === 'docx-ready' && !view.docxStarted) {
      view.docxStarted = true;
      void sendDocx(view);
    } else if (event.data.type === 'docx-rendered') {
      setStatus('');
    } else if (event.data.type === 'docx-failed' && status.dataset.kind !== 'error') {
      setStatus('Word 预览失败', 'error');
    }
    return;
  }
  if (view.entry.type !== 'markdown' || event.origin !== location.origin) return;
  const { command, args } = event.data;
  if (command === 'webviewFinishLoading') {
    if (!view.absolutePath && typeof args?.[0]?.uri === 'string') view.absolutePath = args[0].uri;
    view.markdownReady = true;
    if (eventsConnected) void postMarkdown(view, 'refreshPreview');
  } else if (command === 'updateMarkdown' && typeof args?.[1] === 'string') {
    setStatus('正在保存…');
    void postMarkdown(view, command, args[1]);
  } else if (command === 'clickTagA' && typeof args?.[0]?.href === 'string') {
    try { localLink(view, args[0].href); } catch { setStatus('无法打开此链接。', 'error'); }
  } else if (command === '__serverAppShortcut' && args?.[0] === 'open-file-picker') {
    showFolders(true);
    tree.querySelector('[aria-current="true"], button')?.focus();
  }
});

const events = new EventSource('/api/events');
events.onopen = () => {
  eventsConnected = true;
  if (current?.markdownReady) void postMarkdown(current, 'refreshPreview');
};
events.onerror = () => {
  eventsConnected = false;
  if (current?.entry.type === 'markdown') setStatus('正在重新连接 Markdown 预览…');
};
events.onmessage = (event) => {
  const view = current;
  if (!view?.absolutePath || view.entry.type !== 'markdown') return;
  let data;
  try { data = JSON.parse(event.data); } catch { return; }
  if (data?.type !== 'updateHtml' || typeof data.file !== 'string' || !data.payload) return;
  if (normalizedFilePath(data.file) !== normalizedFilePath(view.absolutePath)) return;
  view.frame.contentWindow.postMessage({ ...data.payload, command: 'updateHtml' }, location.origin);
};

toggleFolders.addEventListener('click', () => showFolders(!folders.classList.contains('is-open')));
document.querySelector('#open-folders').addEventListener('click', () => showFolders(true));
document.querySelector('#refresh-folders').addEventListener('click', refreshTree);
tree.addEventListener('keydown', (event) => {
  if (!event.target.matches('.tree-row')) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    const rows = [...tree.querySelectorAll('.tree-row')].filter((row) => !row.closest('[hidden]'));
    rows[rows.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1)]?.focus();
  } else if (event.key === 'ArrowRight' && event.target.getAttribute('aria-expanded') === 'false') {
    event.target.click();
  } else if (event.key === 'ArrowLeft' && event.target.getAttribute('aria-expanded') === 'true') {
    event.target.click();
  } else {
    return;
  }
  event.preventDefault();
});

refreshTree();
