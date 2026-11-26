const tree = document.querySelector('#file-tree');
const treeMessage = document.querySelector('#tree-message');
const status = document.querySelector('#status');
const folders = document.querySelector('#folders');
const toggleFolders = document.querySelector('#toggle-folders');
const tabList = document.querySelector('#document-tabs');
const documentBar = document.querySelector('#document-bar');
const documentName = document.querySelector('#document-name');
const documentLocation = document.querySelector('#document-location');
const documentFormat = document.querySelector('#document-format');
const documentHint = document.querySelector('#document-hint');
const emptyView = document.querySelector('#empty-view');
const recentList = document.querySelector('#recent-documents');
const recentEmpty = document.querySelector('#recent-empty');
const viewer = document.querySelector('#view');
const formats = { markdown: 'Markdown', pdf: 'PDF', docx: 'Word' };
const icons = { directory: '›', markdown: 'MD', pdf: 'PDF', docx: 'W' };
const extensions = new Map([
  ['md', 'markdown'], ['markdown', 'markdown'], ['mdx', 'markdown'],
  ['pdf', 'pdf'], ['docx', 'docx'],
]);
const recentStorageKey = 'crossnote-docs-server.recent';
const recentLimit = 8;
const expandedFolders = new Set();
const entriesByPath = new Map();
const openViews = new Map();
const viewsByWindow = new Map();
let current;
let treeRequest;
let eventsConnected = false;
let nextTabId = 0;
let recentPaths = readRecentPaths();

function recentEntry(path) {
  if (typeof path !== 'string' || path.includes('\\')) return undefined;
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return undefined;
  const name = parts.at(-1);
  const type = extensions.get(name.includes('.') ? name.split('.').at(-1).toLowerCase() : '');
  return type ? { path, name, type, folder: parts.slice(0, -1).join('/') } : undefined;
}

function readRecentPaths() {
  try {
    const stored = JSON.parse(localStorage.getItem(recentStorageKey));
    if (Array.isArray(stored)) return [...new Set(stored.filter(recentEntry))].slice(0, recentLimit);
  } catch {
    // Some browsers disable storage; keep the history for the current page.
  }
  return [];
}

function showRecentDocuments() {
  const rows = recentPaths.map((path) => {
    const entry = recentEntry(path);
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'recent-row';
    button.title = path;
    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.dataset.type = entry.type;
    icon.textContent = icons[entry.type];
    icon.setAttribute('aria-hidden', 'true');
    const name = document.createElement('span');
    name.className = 'file-name recent-name';
    name.textContent = entry.name;
    const folder = document.createElement('span');
    folder.className = 'recent-path';
    folder.textContent = entry.folder || '根目录';
    button.append(icon, name, folder);
    button.addEventListener('click', () => openDocument(entriesByPath.get(path) ?? entry));
    item.append(button);
    return item;
  });
  recentList.replaceChildren(...rows);
  recentList.hidden = !rows.length;
  recentEmpty.hidden = !!rows.length;
}

function rememberDocument(path) {
  if (!recentEntry(path)) return;
  recentPaths = [path, ...recentPaths.filter((item) => item !== path)].slice(0, recentLimit);
  try {
    localStorage.setItem(recentStorageKey, JSON.stringify(recentPaths));
  } catch {
    // The in-memory recent list remains available.
  }
  showRecentDocuments();
}

function setStatus(message, kind = '') {
  status.textContent = message;
  status.dataset.kind = kind;
  status.title = message;
}

export function showFolders(open) {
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

function setViewStatus(view, message, kind = '') {
  view.status = { message, kind };
  if (current === view) setStatus(message, kind);
}

function selectView(view, focus = false) {
  if (current && current !== view) {
    current.pane.hidden = true;
    current.pane.inert = true;
    current.tab.classList.remove('is-active');
    current.label.tabIndex = -1;
    current.label.setAttribute('aria-selected', 'false');
  }
  current = view;
  tabList.hidden = !view;
  documentBar.hidden = !view;
  emptyView.hidden = !!view;
  for (const row of tree.querySelectorAll('.tree-row[aria-current]')) row.removeAttribute('aria-current');

  if (!view) {
    setStatus('');
    if (focus) tree.querySelector('button')?.focus();
    return;
  }

  const { entry } = view;
  view.pane.hidden = false;
  view.pane.inert = false;
  view.tab.classList.add('is-active');
  view.label.tabIndex = 0;
  view.label.setAttribute('aria-selected', 'true');
  documentName.textContent = entry.name;
  documentName.title = entry.name;
  documentLocation.textContent = entry.path.substring(0, entry.path.lastIndexOf('/')) || '根目录';
  documentFormat.textContent = formats[entry.type];
  documentHint.hidden = entry.type !== 'markdown';
  const row = [...tree.querySelectorAll('.tree-row')].find((button) => button.dataset.path === entry.path);
  row?.setAttribute('aria-current', 'true');
  setStatus(view.status.message, view.status.kind);
  if (focus) view.label.focus({ preventScroll: true });
  view.label.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  flushPreviewUpdate(view);
}

function closeView(view) {
  if (hasUnsavedPreviewEdits(view) && !window.confirm('这个文件有未保存的编辑。关闭标签并放弃修改？')) return;
  const ordered = [...openViews.values()];
  const index = ordered.indexOf(view);
  const next = ordered[index + 1] ?? ordered[index - 1];
  const restoreFocus = view.tab.contains(document.activeElement);
  view.request.abort();
  view.editorObserver?.disconnect();
  viewsByWindow.delete(view.frame.contentWindow);
  openViews.delete(view.entry.path);
  view.tab.remove();
  view.pane.remove();
  if (current === view) selectView(next, true);
  else if (restoreFocus) current?.label.focus({ preventScroll: true });
}

function createTab(entry, id) {
  const tab = document.createElement('div');
  tab.className = 'document-tab';
  tab.setAttribute('role', 'presentation');
  const label = document.createElement('button');
  label.type = 'button';
  label.id = `tab-${id}`;
  label.className = 'document-tab-label';
  label.setAttribute('role', 'tab');
  label.setAttribute('aria-selected', 'false');
  label.setAttribute('aria-controls', `panel-${id}`);
  label.title = entry.path;
  label.tabIndex = -1;
  const icon = document.createElement('span');
  icon.className = 'tree-icon';
  icon.dataset.type = entry.type;
  icon.textContent = icons[entry.type];
  icon.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'file-name';
  name.textContent = entry.name;
  label.append(icon, name);
  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'document-tab-close';
  close.setAttribute('aria-label', `关闭 ${entry.name}`);
  close.title = `关闭 ${entry.name}`;
  close.tabIndex = -1;
  close.textContent = '×';
  tab.append(label, close);
  return { tab, label, close };
}

export function openDocument(entry) {
  if (!Object.hasOwn(formats, entry.type)) return;
  const existing = openViews.get(entry.path);
  rememberDocument(entry.path);
  showFolders(false);
  if (existing) {
    selectView(existing, true);
    return;
  }
  const id = ++nextTabId;
  const { tab, label, close } = createTab(entry, id);
  const pane = document.createElement('div');
  pane.id = `panel-${id}`;
  pane.className = 'document-pane';
  pane.setAttribute('role', 'tabpanel');
  pane.setAttribute('aria-labelledby', label.id);
  const frame = document.createElement('iframe');
  frame.className = 'document-frame';
  frame.title = `${formats[entry.type]} · ${entry.name}`;
  const view = {
    entry, frame, pane, tab, label,
    request: new AbortController(),
    absolutePath: entry.absolutePath,
    status: { message: '正在打开…', kind: '' },
  };

  if (entry.type === 'docx') {
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = '/docx.html';
  } else {
    frame.src = urlFor(`/view/${entry.type}`, entry.path);
    frame.addEventListener('load', () => {
      if (entry.type === 'pdf' || !view.markdownReady) setViewStatus(view, '');
    });
  }

  label.addEventListener('click', () => selectView(view));
  close.addEventListener('click', () => closeView(view));
  pane.append(frame);
  tabList.append(tab);
  viewer.append(pane);
  openViews.set(entry.path, view);
  viewsByWindow.set(frame.contentWindow, view);
  selectView(view, true);
}

tabList.addEventListener('keydown', (event) => {
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const ordered = [...openViews.values()];
  const index = ordered.findIndex(({ label }) => label === event.target);
  if (index < 0) return;
  let next;
  switch (event.key) {
    case 'ArrowLeft': next = ordered[(index + ordered.length - 1) % ordered.length]; break;
    case 'ArrowRight': next = ordered[(index + 1) % ordered.length]; break;
    case 'Home': next = ordered[0]; break;
    case 'End': next = ordered.at(-1); break;
    case 'Delete': closeView(ordered[index]); break;
    default: return;
  }
  event.preventDefault();
  if (next) selectView(next, true);
});

async function postMarkdown(view, command, text) {
  try {
    const payload = command === 'updateMarkdown' ? { command, text } : { command, args: [] };
    await checkResponse(await fetch(urlFor('/api/markdown', view.entry.path), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }));
    setViewStatus(view, command === 'updateMarkdown' ? '已保存到原文件' : '');
  } catch (error) {
    setViewStatus(view, `${command === 'updateMarkdown' ? '保存失败' : '刷新失败'}。${error.message}`, 'error');
  }
}

async function sendDocx(view) {
  try {
    const response = await checkResponse(await fetch(urlFor('/api/document', view.entry.path), { signal: view.request.signal }));
    const bytes = await response.arrayBuffer();
    if (view.request.signal.aborted) return;
    // A sandboxed iframe has an opaque origin. Send only to the verified frame.
    view.frame.contentWindow.postMessage({ type: 'docx-data', bytes }, '*', [bytes]);
  } catch (error) {
    if (view.request.signal.aborted) return;
    setViewStatus(view, `无法读取 Word 文件。${error.message}`, 'error');
    view.frame.contentWindow.postMessage({ type: 'docx-error' }, '*');
  }
}

function normalizedFilePath(file) {
  const normalized = file.replaceAll('\\', '/');
  return /^(?:[a-z]:\/|\/\/)/i.test(normalized) ? normalized.toLowerCase() : normalized;
}

function hasUnsavedPreviewEdits(view) {
  if (view.entry.type !== 'markdown' || !view.frame.contentDocument?.querySelector('.markdown-editor')) return false;
  const text = view.frame.contentWindow.editor?.getValue();
  return typeof text === 'string' && text !== view.renderedMarkdown;
}

function flushPreviewUpdate(view) {
  if (current !== view || !view.markdownReady || !view.pendingHtml) return;
  const document = view.frame.contentDocument;
  if (document?.querySelector('.markdown-editor')) {
    // Replacing the preview HTML would remove the editor's mount point.
    if (!view.editorObserver) {
      view.editorObserver = new MutationObserver(() => flushPreviewUpdate(view));
      view.editorObserver.observe(document.body, { childList: true, subtree: true });
    }
    return;
  }
  view.editorObserver?.disconnect();
  view.editorObserver = undefined;
  const update = view.pendingHtml;
  view.pendingHtml = undefined;
  view.renderedMarkdown = update.markdown;
  view.frame.contentWindow.postMessage(update, location.origin);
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
  const view = viewsByWindow.get(event.source);
  if (!view || !event.data || typeof event.data !== 'object') return;
  if (view.entry.type === 'docx' && event.origin === 'null') {
    if (event.data.type === 'docx-ready' && !view.docxStarted) {
      view.docxStarted = true;
      void sendDocx(view);
    } else if (event.data.type === 'docx-rendered') {
      setViewStatus(view, '');
    } else if (event.data.type === 'docx-failed' && view.status.kind !== 'error') {
      setViewStatus(view, 'Word 预览失败', 'error');
    }
    return;
  }
  if (view.entry.type !== 'markdown' || event.origin !== location.origin) return;
  const { command, args } = event.data;
  if (command === 'webviewFinishLoading') {
    if (!view.absolutePath && typeof args?.[0]?.uri === 'string') view.absolutePath = args[0].uri;
    view.markdownReady = true;
    if (view.pendingHtml) flushPreviewUpdate(view);
    else if (eventsConnected) void postMarkdown(view, 'refreshPreview');
  } else if (command === 'updateMarkdown' && typeof args?.[1] === 'string') {
    setViewStatus(view, '正在保存…');
    void postMarkdown(view, command, args[1]);
  } else if (current === view && command === 'clickTagA' && typeof args?.[0]?.href === 'string') {
    try { localLink(view, args[0].href); } catch { setViewStatus(view, '无法打开此链接。', 'error'); }
  } else if (current === view && command === '__serverAppShortcut' && args?.[0] === 'open-file-picker') {
    document.dispatchEvent(new CustomEvent('document-search-request'));
  } else if (current === view && command === '__serverAppShortcut' && args?.[0] === 'close-tab') {
    closeView(view);
  }
});

window.addEventListener('keydown', (event) => {
  if (!current || document.querySelector('#file-search').open || event.defaultPrevented || event.isComposing ||
      event.ctrlKey || event.metaKey || event.shiftKey || !event.altKey || event.key.toLowerCase() !== 'w') return;
  event.preventDefault();
  if (!event.repeat) closeView(current);
});

window.addEventListener('storage', (event) => {
  if (event.key === recentStorageKey || event.key === null) {
    recentPaths = readRecentPaths();
    showRecentDocuments();
  }
});

const events = new EventSource('/api/events');
events.onopen = () => {
  eventsConnected = true;
  for (const view of openViews.values()) {
    if (view.markdownReady) void postMarkdown(view, 'refreshPreview');
  }
};
events.onerror = () => {
  eventsConnected = false;
  for (const view of openViews.values()) {
    if (view.entry.type === 'markdown') setViewStatus(view, '正在重新连接 Markdown 预览…');
  }
};
events.onmessage = (event) => {
  let data;
  try { data = JSON.parse(event.data); } catch { return; }
  if (data?.type !== 'updateHtml' || typeof data.file !== 'string' || !data.payload) return;
  const file = normalizedFilePath(data.file);
  for (const view of openViews.values()) {
    if (!view.absolutePath || normalizedFilePath(view.absolutePath) !== file) continue;
    view.pendingHtml = { ...data.payload, command: 'updateHtml' };
    flushPreviewUpdate(view);
  }
};

toggleFolders.addEventListener('click', () => showFolders(!folders.classList.contains('is-open')));
document.querySelector('#open-folders').addEventListener('click', () => showFolders(true));
document.querySelector('#refresh-folders').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  button.disabled = true;
  refreshTree();
  try {
    await checkResponse(await fetch('/api/search/refresh', { method: 'POST' }));
    setStatus('文件索引已更新');
  } catch (error) {
    setStatus(`无法刷新文件索引：${error.message}`, 'error');
  } finally {
    button.disabled = false;
  }
});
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

showRecentDocuments();
refreshTree();
