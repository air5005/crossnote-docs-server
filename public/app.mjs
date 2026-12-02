import { createMarkdownEditor } from './markdown-editor.mjs';

const tree = document.querySelector('#file-tree');
const treeMessage = document.querySelector('#tree-message');
const treeMenu = document.querySelector('#tree-menu');
const transferHint = document.querySelector('#tree-transfer-hint');
const sourceFilter = document.querySelector('#source-filter');
const sourceStorageKey = 'crossnote-docs-server.tree-source';
const status = document.querySelector('#status');
const folders = document.querySelector('#folders');
const toggleFolders = document.querySelector('#toggle-folders');
const tabList = document.querySelector('#document-tabs');
const terminalTrigger = document.querySelector('#open-terminals');
const terminalPicker = document.querySelector('#terminal-picker');
const terminalOptions = document.querySelector('#terminal-options');
const documentBar = document.querySelector('#document-bar');
const documentName = document.querySelector('#document-name');
const documentLocation = document.querySelector('#document-location');
const documentFormat = document.querySelector('#document-format');
const pdfEditButton = document.querySelector('#pdf-edit');
const remoteFileTools = document.querySelector('#remote-file-tools');
const officeEditButton = document.querySelector('#office-edit');
const remoteDownload = document.querySelector('#remote-file-download');
const remoteReplaceButton = document.querySelector('#remote-file-replace');
const replaceDialog = document.querySelector('#replace-dialog');
const replaceForm = document.querySelector('#replace-form');
const replaceInput = document.querySelector('#replace-input');
const replaceStatus = document.querySelector('#replace-status');
const replaceSubmit = document.querySelector('#replace-submit');
const replaceCancel = document.querySelector('#replace-cancel');
const uploadDialog = document.querySelector('#upload-dialog');
const uploadInput = document.querySelector('#upload-input');
const uploadStatus = document.querySelector('#upload-status');
const uploadProgress = document.querySelector('#upload-progress');
const uploadErrors = document.querySelector('#upload-errors');
const uploadSubmit = document.querySelector('#upload-submit');
const uploadCancel = document.querySelector('#upload-cancel');
const renameDialog = document.querySelector('#rename-dialog');
const renameInput = document.querySelector('#rename-input');
const renameStatus = document.querySelector('#rename-status');
const renameSubmit = document.querySelector('#rename-submit');
const renameCancel = document.querySelector('#rename-cancel');
const markdownTools = document.querySelector('#markdown-tools');
const markdownState = document.querySelector('#markdown-state');
const editButton = document.querySelector('#markdown-edit');
const previewButton = document.querySelector('#markdown-preview');
const saveButton = document.querySelector('#markdown-save');
const revertButton = document.querySelector('#markdown-revert');
const emptyView = document.querySelector('#empty-view');
const recentList = document.querySelector('#recent-documents');
const recentEmpty = document.querySelector('#recent-empty');
const viewer = document.querySelector('#view');
const formats = { markdown: 'Markdown', pdf: 'PDF', docx: 'Word', xlsx: 'Excel', json: 'JSON', jsonl: 'JSONL', xmind: 'XMind', file: '文件' };
const icons = { directory: '›', markdown: 'MD', pdf: 'PDF', docx: 'W', xlsx: 'XL', json: '{}', jsonl: '{}', xmind: 'XM', file: 'F', terminal: '>_' };
const officeTypes = new Set(['docx', 'xlsx']);
const remoteSourceTypes = new Set(['file', 'json', 'jsonl']);
const extensions = new Map([
  ['md', 'markdown'], ['markdown', 'markdown'], ['mdx', 'markdown'],
  ['pdf', 'pdf'], ['docx', 'docx'], ['xlsx', 'xlsx'], ['json', 'json'], ['jsonl', 'jsonl'], ['xmind', 'xmind'],
]);
const recentStorageKey = 'crossnote-docs-server.recent';
const recentLimit = 8;
const expandedFolders = new Set();
const collapsedHosts = new Set();
const entriesByPath = new Map();
const treeLoads = new WeakMap();
const openViews = new Map();
const viewsByWindow = new Map();
let current;
let replacement;
let upload;
let rename;
let menuTrigger;
let dropTarget;
let treeRequest;
let revealRevision = 0;
let eventsConnected = false;
let nextTabId = 0;
let roots = [];
let terminalOrigin;
let terminalNodes = [];
let selectedSource = 'all';
let rootMetadataLoaded = false;
let recentPaths = readRecentPaths();

function documentKey({ root, rootKey, path }) {
  return JSON.stringify([rootKey ?? root ?? '0', path]);
}

function documentDirectory(entry) {
  if (entry.type === 'terminal') return nodeAddress(entry);
  const folder = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/')));
  return [roots.length > 1 || entry.remote ? entry.rootName : '', folder].filter(Boolean).join(' / ') || '根目录';
}

function recentEntry(value) {
  const { path, root, rootKey } = typeof value === 'string' ? { path: value } : (value ?? {});
  if (typeof path !== 'string' || path.includes('\\')) return undefined;
  const parts = path.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return undefined;
  const name = parts.at(-1);
  const type = extensions.get(name.includes('.') ? name.split('.').at(-1).toLowerCase() : '') ??
    ((rootKey ?? root)?.startsWith?.('remote:') ? 'file' : undefined);
  if (!type || (root !== undefined && typeof root !== 'string') ||
      (rootKey !== undefined && typeof rootKey !== 'string')) return undefined;
  return { path, name, type, root, rootKey };
}

function resolveEntryRoot(entry) {
  const match = entry.rootKey
    ? roots.find((root) => root.key === entry.rootKey)
    : roots.find((root) => root.id === (entry.root ?? '0'));
  if (match) {
    if (entry.type === 'file' && !match.fileWrite) return undefined;
    return { ...entry, root: match.id, rootName: match.name, rootKey: match.key, remote: match.remote, host: match.host };
  }
  if (rootMetadataLoaded && !entry.rootKey && !roots.length) return entry;
  return undefined;
}

function readRecentPaths() {
  try {
    const stored = JSON.parse(localStorage.getItem(recentStorageKey));
    if (Array.isArray(stored)) {
      const entries = stored.map(recentEntry).filter(Boolean);
      return [...new Map(entries.map((entry) => [documentKey(entry), entry])).values()].slice(0, recentLimit);
    }
  } catch {
    // Some browsers disable storage; keep the history for the current page.
  }
  return [];
}

function showRecentDocuments() {
  const entries = recentPaths.map(resolveEntryRoot).filter(Boolean);
  const unique = new Map(entries.map((entry) => [documentKey(entry), entry]));
  const rows = [...unique.values()].map((entry) => {
    const item = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'recent-row';
    const location = documentDirectory(entry);
    button.title = `${location} / ${entry.name}`;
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
    folder.textContent = location;
    button.append(icon, name, folder);
    button.addEventListener('click', () => openDocument(entriesByPath.get(documentKey(entry)) ?? entry));
    item.append(button);
    return item;
  });
  recentList.replaceChildren(...rows);
  recentList.hidden = !rows.length;
  recentEmpty.hidden = !!rows.length;
}

function rememberDocument(entry) {
  if (!recentEntry(entry)) return;
  const key = documentKey(entry);
  const stored = entry.rootKey || (entry.root && entry.root !== '0')
    ? { path: entry.path, root: entry.root, rootKey: entry.rootKey }
    : entry.path;
  recentPaths = [recentEntry(stored), ...recentPaths.filter((item) =>
    documentKey(resolveEntryRoot(item) ?? item) !== key)].slice(0, recentLimit);
  saveRecentDocuments();
}

function saveRecentDocuments() {
  try {
    localStorage.setItem(recentStorageKey, JSON.stringify(recentPaths.map(({ path, root, rootKey }) =>
      root || rootKey ? { path, root, rootKey } : path)));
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

function setupSidebarSplitter() {
  const splitter = document.querySelector('#sidebar-splitter');
  if (!splitter?.parentElement) return;
  const workspace = splitter.parentElement;
  const storageKey = 'crossnote-docs-server.sidebar-width';
  const minWidth = 180;
  const maxWidth = () => Math.max(minWidth, Math.min(620, Math.floor(workspace.clientWidth * .56)));
  let desiredWidth = 286;
  let drag;

  function resize(width) {
    desiredWidth = width;
    const maximum = maxWidth();
    const actual = Math.min(maximum, Math.max(minWidth, Math.round(width)));
    workspace.style.setProperty('--sidebar-width', `${actual}px`);
    splitter.setAttribute('aria-valuemax', String(maximum));
    splitter.setAttribute('aria-valuenow', String(actual));
    return actual;
  }

  function rememberWidth() {
    try {
      localStorage.setItem(storageKey, String(desiredWidth));
    } catch {
      // The width still applies for the current page.
    }
  }

  try {
    const stored = Number(localStorage.getItem(storageKey));
    if (Number.isFinite(stored) && stored >= minWidth && stored <= 620) desiredWidth = stored;
  } catch {
    // Use the initial width when storage is unavailable.
  }
  resize(desiredWidth);
  window.addEventListener('resize', () => resize(desiredWidth));

  splitter.addEventListener('pointerdown', (event) => {
    if (!event.isPrimary || event.button !== 0) return;
    event.preventDefault();
    drag = { pointer: event.pointerId, x: event.clientX, width: folders.getBoundingClientRect().width };
    splitter.focus({ preventScroll: true });
    splitter.setPointerCapture(event.pointerId);
    document.body.classList.add('sidebar-resizing');
  });
  splitter.addEventListener('pointermove', (event) => {
    if (drag?.pointer !== event.pointerId) return;
    desiredWidth = resize(drag.width + event.clientX - drag.x);
  });
  splitter.addEventListener('lostpointercapture', (event) => {
    if (drag?.pointer !== event.pointerId) return;
    drag = undefined;
    document.body.classList.remove('sidebar-resizing');
    rememberWidth();
  });
  splitter.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 48 : 16;
    const width = folders.getBoundingClientRect().width;
    const widths = { ArrowLeft: width - step, ArrowRight: width + step, Home: minWidth, End: maxWidth() };
    if (!Object.hasOwn(widths, event.key)) return;
    event.preventDefault();
    desiredWidth = resize(widths[event.key]);
    rememberWidth();
  });
}

export function showFolders(open) {
  folders.classList.toggle('is-open', open);
  toggleFolders.setAttribute('aria-expanded', String(open));
  if (open) void revealCurrentFile();
}

function urlFor(route, { path, root, rootKey }, query = {}) {
  const params = new URLSearchParams({ path, ...query });
  const directory = rootKey ?? root;
  if (directory !== undefined) params.set('root', directory);
  return `${route}?${params}`;
}

async function checkResponse(response) {
  if (response.ok) return response;
  const detail = await response.json().catch(() => null);
  throw new Error(typeof detail?.error === 'string' ? detail.error : `HTTP ${response.status}`);
}

function setFolderOpen(entry, button, children, open, signal) {
  children.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  const key = documentKey(entry);
  if (!open) {
    expandedFolders.delete(key);
    return;
  }
  expandedFolders.add(key);
  return loadTree(entry, children, signal);
}

function treeButton(label, type) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'tree-row';
  button.title = label;
  const icon = document.createElement('span');
  icon.className = 'tree-icon';
  icon.dataset.type = type;
  icon.textContent = icons[type];
  icon.setAttribute('aria-hidden', 'true');
  const name = document.createElement('span');
  name.className = 'file-name';
  name.textContent = label;
  button.append(icon, name);
  return button;
}

function remoteDownloadLink(entry) {
  const archive = entry.type === 'directory';
  const link = document.createElement('a');
  link.href = urlFor('/api/remote-file', entry, { action: archive ? 'archive' : 'download' });
  link.download = archive ? entry.name.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') + '.zip' : entry.name;
  link.textContent = archive ? '下载 ZIP' : '下载';
  link.setAttribute('aria-label', '下载 ' + entry.name);
  return link;
}

function clearDropTarget() {
  dropTarget?.classList.remove('is-drop-target');
  dropTarget = undefined;
}

function isLocalDrag(event) {
  return event.dataTransfer?.types.includes('Files');
}

function transferDrop(heading, entry, button, children) {
  heading.addEventListener('dragover', (event) => {
    if (!isLocalDrag(event) || uploadDialog.open || renameDialog.open) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    if (heading !== dropTarget) {
      clearDropTarget();
      dropTarget = heading;
      heading.classList.add('is-drop-target');
    }
  });
  heading.addEventListener('dragleave', (event) => {
    if (dropTarget === heading && !heading.contains(event.relatedTarget)) clearDropTarget();
  });
  heading.addEventListener('drop', (event) => {
    if (!isLocalDrag(event)) return;
    event.preventDefault();
    clearDropTarget();
    const items = [...event.dataTransfer.items].filter(item => item.kind === 'file').map(item => {
      const source = item.webkitGetAsEntry?.();
      return source ? { source, name: source.name } : localFileItem(item.getAsFile());
    }).filter(Boolean);
    if (!items.length) items.push(...[...event.dataTransfer.files].map(localFileItem));
    if (!items.length) return;
    const batch = openUpload(entry, button, children);
    if (batch) void startUpload(batch, items);
  });
}

for (const type of ['dragover', 'drop']) {
  window.addEventListener(type, (event) => {
    if (!isLocalDrag(event)) return;
    if (type === 'drop' || !event.defaultPrevented) clearDropTarget();
    if (event.defaultPrevented) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'none';
  });
}

function addRemoteActions(entry, button, heading, actions) {
  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'tree-action tree-more';
  trigger.textContent = '⋯';
  trigger.title = '文件操作';
  trigger.setAttribute('aria-label', entry.name + ' 的操作');
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', treeMenu.id);
  heading.append(trigger);

  const openMenu = (event, atPointer = false) => {
    event.preventDefault();
    const alreadyOpen = menuTrigger === trigger;
    treeMenu.hidePopover();
    if (alreadyOpen && !atPointer) return;
    const items = actions.map(({ element, run }) => {
      element.setAttribute('role', 'menuitem');
      element.tabIndex = -1;
      element.onclick = () => {
        treeMenu.hidePopover();
        trigger.focus({ preventScroll: true });
        run?.();
      };
      return element;
    });
    treeMenu.replaceChildren(...items);
    menuTrigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    const bounds = trigger.getBoundingClientRect();
    const x = atPointer && event.clientX ? event.clientX : bounds.right;
    const y = atPointer && event.clientY ? event.clientY : bounds.bottom + 4;
    treeMenu.style.left = '0px';
    treeMenu.style.top = '0px';
    treeMenu.showPopover();
    treeMenu.style.left = `${Math.max(4, Math.min(x - (atPointer ? 0 : treeMenu.offsetWidth), innerWidth - treeMenu.offsetWidth - 4))}px`;
    treeMenu.style.top = `${Math.max(4, Math.min(y, innerHeight - treeMenu.offsetHeight - 4))}px`;
    items[0].focus({ preventScroll: true });
  };
  trigger.addEventListener('click', openMenu);
  heading.addEventListener('contextmenu', event => event.preventDefault());
  heading.addEventListener('pointerup', (event) => {
    // Opening before the button is released can trigger the popover's light dismissal.
    const macControlClick = event.button === 0 && event.ctrlKey && navigator.platform.startsWith('Mac');
    if (event.button === 2 || macControlClick) openMenu(event, true);
  });
  button.addEventListener('keydown', (event) => {
    if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) openMenu(event);
  });
}

function treeMenuButton(className, text, run) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.textContent = text;
  return { element: button, run };
}

treeMenu.addEventListener('beforetoggle', (event) => {
  if (event.newState !== 'closed') return;
  menuTrigger?.setAttribute('aria-expanded', 'false');
  menuTrigger = undefined;
});
treeMenu.addEventListener('keydown', (event) => {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Escape', 'Tab'].includes(event.key)) return;
  if (event.key === 'Escape' || event.key === 'Tab') {
    const trigger = menuTrigger;
    treeMenu.hidePopover();
    trigger?.focus({ preventScroll: true });
    if (event.key === 'Escape') event.preventDefault();
    return;
  }
  event.preventDefault();
  const items = [...treeMenu.children];
  const index = items.indexOf(document.activeElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
    (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next].focus({ preventScroll: true });
});
tree.addEventListener('scroll', () => treeMenu.hidePopover(), { passive: true });

function treeRow(entry) {
  const key = documentKey(entry);
  if (entry.type !== 'directory') entriesByPath.set(key, entry);
  const item = document.createElement('li');
  item.dataset.document = key;
  const heading = document.createElement('div');
  heading.className = 'tree-entry';
  const button = treeButton(entry.name, entry.type);
  button.dataset.document = key;
  if (entry.sourceRoot) {
    button.classList.add('tree-root');
    const state = document.createElement('span');
    state.className = 'tree-source';
    state.dataset.source = entry.remote ? 'remote' : 'local';
    state.dataset.offline = String(entry.remote === true && !entry.online);
    state.textContent = entry.remote ? (entry.online ? '远端' : '远端 · 离线') : '本地';
    button.append(state);
    button.title = entry.name + '（' + state.textContent + '）';
  }
  heading.append(button);
  item.append(heading);

  const mount = remoteRoot({ entry });
  const archive = entry.type === 'directory';
  const managed = mount?.online && mount.fileManage;
  const actions = [];
  if (archive) {
    const children = document.createElement('ul');
    children.className = 'file-list';
    item.append(children);
    void setFolderOpen(entry, button, children, expandedFolders.has(key), treeRequest.signal);
    button.addEventListener('click', () => {
      void setFolderOpen(entry, button, children, children.hidden, treeRequest.signal);
    });
    if (canUploadTo(mount)) {
      transferDrop(heading, entry, button, children);
      const { element, run } = treeMenuButton('tree-upload', '上传文件…', () => openUpload(entry, button, children));
      if (managed) {
        actions.push({ element, run });
      } else {
        element.classList.add('tree-action');
        element.textContent = '上传';
        element.setAttribute('aria-label', '上传到 ' + entry.name);
        element.onclick = run;
        heading.append(element);
      }
    }
  } else {
    if (current && documentKey(current.entry) === key) button.setAttribute('aria-current', 'true');
    button.addEventListener('click', () => openDocument(entry));
  }
  if (managed || (!archive && mount?.online && mount.fileWrite)) {
    const link = remoteDownloadLink(entry);
    link.className = 'tree-download';
    if (managed) {
      actions.unshift({ element: link });
      button.draggable = true;
      button.addEventListener('dragstart', (event) => {
        if (!event.dataTransfer) return;
        const mime = archive ? 'application/zip' : 'application/octet-stream';
        const filename = link.download.replace(/:/g, '_');
        event.dataTransfer.effectAllowed = 'copy';
        event.dataTransfer.setData('DownloadURL', `${mime}:${filename}:${link.href}`);
        event.dataTransfer.setData('text/uri-list', link.href);
      });
    } else {
      link.classList.add('tree-action');
      heading.append(link);
    }
  }
  if (managed && mount.writable && !entry.sourceRoot) {
    actions.push(treeMenuButton('tree-rename', '重命名…', () => openRename(entry)));
  }
  if (actions.length) addRemoteActions(entry, button, heading, actions);
  return item;
}

function directoryMessage(container, message) {
  const item = document.createElement('li');
  item.className = 'tree-message';
  item.textContent = message;
  container.replaceChildren(item);
}

function loadTree(directory, container, signal) {
  if (container.dataset.loaded) return;
  let pending = treeLoads.get(container);
  if (!pending) {
    pending = readTree(directory, container, signal).finally(() => treeLoads.delete(container));
    treeLoads.set(container, pending);
  }
  return pending;
}

function showRootFolders() {
  return roots.length > 1 || roots[0]?.remote === true;
}

function matchesSource(source) {
  return selectedSource === 'all' || source === selectedSource;
}

function setHostOpen(group, open) {
  group.querySelector('.tree-host').setAttribute('aria-expanded', String(open));
  group.lastElementChild.hidden = !open;
  if (open) collapsedHosts.delete(group.dataset.host);
  else collapsedHosts.add(group.dataset.host);
}

function createHostGroup(host) {
  const group = document.createElement('li');
  group.dataset.host = host;
  group.dataset.source = 'remote';
  const button = treeButton(host, 'directory');
  button.classList.add('tree-host');
  const mounts = document.createElement('ul');
  mounts.className = 'file-list';
  const heading = document.createElement('div');
  heading.className = 'host-heading';
  heading.append(button);
  group.append(heading, mounts);
  setHostOpen(group, !collapsedHosts.has(host));
  button.addEventListener('click', () => setHostOpen(group, mounts.hidden));
  return group;
}

function nodeAddress(node) {
  const host = node.host.includes(':') ? '[' + node.host + ']' : node.host;
  return host + ':' + node.port;
}

function chooseTerminal(host) {
  const nodes = host ? terminalNodes.filter(node => node.host === host) : terminalNodes;
  if (nodes.length === 1) return openTerminal(nodes[0]);
  if (!nodes.length) return;
  const choices = nodes.map(node => {
    const item = document.createElement('li');
    const button = treeButton(node.name, 'terminal');
    button.classList.add('terminal-option');
    button.dataset.node = node.id;
    const endpoint = document.createElement('span');
    endpoint.className = 'terminal-endpoint';
    endpoint.textContent = nodeAddress(node);
    button.append(endpoint);
    button.addEventListener('click', () => {
      terminalPicker.close();
      const latest = terminalNodes.find(candidate => candidate.id === node.id);
      if (latest) openTerminal(latest);
    });
    item.append(button);
    return item;
  });
  terminalOptions.replaceChildren(...choices);
  terminalPicker.showModal();
  terminalOptions.querySelector('button').focus();
}

terminalTrigger.addEventListener('click', () => chooseTerminal());
document.querySelector('#close-terminals').addEventListener('click', () => terminalPicker.close());

function showTerminalEntries() {
  terminalTrigger.hidden = !terminalNodes.length;
  terminalTrigger.setAttribute('aria-haspopup', terminalNodes.length > 1 ? 'dialog' : 'false');
  const list = tree.firstElementChild;
  if (!list?.dataset.loaded) return;
  const hosts = new Set(terminalNodes.map(node => node.host));
  const groups = new Map([...list.children].filter(row => row.dataset.host).map(row => [row.dataset.host, row]));
  for (const [host, group] of groups) {
    if (hosts.has(host)) continue;
    group.querySelector('.host-terminal')?.remove();
    if (!group.lastElementChild.childElementCount) group.remove();
  }
  for (const host of hosts) {
    let group = groups.get(host);
    if (!group) {
      group = createHostGroup(host);
      list.append(group);
    }
    if (group.querySelector('.host-terminal')) continue;
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'host-terminal';
    button.textContent = 'SSH 终端';
    button.setAttribute('aria-label', '打开 ' + host + ' 的 SSH 终端');
    button.title = button.getAttribute('aria-label');
    button.addEventListener('click', () => chooseTerminal(host));
    group.firstElementChild.append(button);
  }
  filterRootRows();
}

async function syncTerminals(signal) {
  let origin;
  let nodes = [];
  try {
    const response = await fetch('/api/ssh-terminals', { signal, cache: 'no-store' });
    if (response.ok) {
      const data = await response.json();
      if (data.origin) {
        const endpoint = new URL(data.origin);
        if (endpoint.origin !== data.origin || endpoint.origin === location.origin || endpoint.protocol !== 'http:' ||
            !/^(?:127\.\d+\.\d+\.\d+|\[::1\]|localhost)$/.test(endpoint.hostname)) throw new Error('终端地址无效');
        nodes = data.nodes.filter(node => typeof node.id === 'string' && typeof node.name === 'string' &&
          typeof node.host === 'string' && Number.isInteger(node.port)).map(({ id, name, host, port }) => ({ id, name, host, port }));
        origin = endpoint.origin;
      }
    }
  } catch { /* Document browsing works independently of the terminal service. */ }
  if (signal.aborted || (origin === terminalOrigin && JSON.stringify(nodes) === JSON.stringify(terminalNodes))) return;
  terminalOrigin = origin;
  terminalNodes = nodes;
  if (terminalPicker.open) terminalPicker.close();
  showTerminalEntries();
}

function rootRows() {
  const groups = new Map();
  const rows = [];
  for (const { id, key, name, remote, online, host } of roots) {
    const row = treeRow({ type: 'directory', path: '', root: id, rootKey: key, name, remote, online, sourceRoot: true });
    row.dataset.source = remote ? 'remote' : 'local';
    if (!remote || !host) {
      rows.push(row);
      continue;
    }
    let group = groups.get(host);
    if (!group) {
      group = createHostGroup(host);
      groups.set(host, group);
      rows.push(group);
    }
    group.lastElementChild.append(row);
  }
  return rows;
}

function filterRootRows() {
  const list = tree.firstElementChild;
  if (!list?.dataset.loaded) return;
  let visible = 0;
  for (const row of list.children) {
    row.hidden = !matchesSource(row.dataset.source);
    if (!row.hidden) visible++;
  }
  const hasSource = roots.some((root) => matchesSource(root.remote ? 'remote' : 'local'));
  const managed = roots.filter(root => root.remote && root.online && root.fileManage);
  transferHint.hidden = !matchesSource('remote') || !managed.length;
  transferHint.textContent = managed.some(canUploadTo)
    ? '拖入远端目录上传 · 拖出文件或目录下载' : '拖出远端文件或目录下载';
  treeMessage.textContent = hasSource || selectedSource === 'all' ? '该目录没有可查看的文件。' :
    selectedSource === 'local' ? '尚未添加本地目录。' : '尚未添加远端节点。';
  treeMessage.hidden = visible > 0;
}

function selectSource(source) {
  selectedSource = source;
  for (const button of sourceFilter.querySelectorAll('button')) {
    button.setAttribute('aria-pressed', String(button.dataset.source === source));
  }
  filterRootRows();
  tree.style.removeProperty('--tree-reveal-space');
  void revealCurrentFile();
}

async function readTree(directory, container, signal) {
  const isRoot = !directory;
  container.setAttribute('aria-busy', 'true');
  if (!isRoot) directoryMessage(container, '正在读取…');
  try {
    const response = await checkResponse(await fetch(urlFor('/api/tree', directory ?? { path: '' }), { signal }));
    const { entries, roots: sourceRoots } = await response.json();
    if (signal.aborted) return;
    if (isRoot) {
      roots = sourceRoots ?? [];
      rootMetadataLoaded = true;
      showRecentDocuments();
      if (current?.entry.remote) syncMarkdownTools(current);
    }
    const rows = isRoot && showRootFolders() ? rootRows() :
      entries.filter((entry) => Object.hasOwn(icons, entry.type)).map((entry) => {
        const row = treeRow(entry);
        if (isRoot) row.dataset.source = 'local';
        return row;
      });
    container.replaceChildren(...rows);
    container.dataset.loaded = 'true';
    if (isRoot) {
      showTerminalEntries();
    } else if (!rows.length) {
      directoryMessage(container, '没有可查看的文件。');
    }
  } catch (error) {
    if (signal.aborted) return;
    if (isRoot) {
      treeMessage.hidden = false;
      treeMessage.textContent = `无法读取目录。${error.message}`;
    } else {
      directoryMessage(container, '无法读取。' + error.message);
    }
  } finally {
    if (!signal.aborted) container.setAttribute('aria-busy', 'false');
  }
}

function refreshTree() {
  treeRequest?.abort();
  treeRequest = new AbortController();
  treeMenu.hidePopover();
  clearDropTarget();
  entriesByPath.clear();
  tree.style.removeProperty('--tree-reveal-space');
  const rootList = document.createElement('ul');
  rootList.className = 'file-list';
  tree.replaceChildren(rootList);
  tree.setAttribute('aria-busy', 'false');
  treeMessage.textContent = '正在读取目录…';
  treeMessage.hidden = false;
  void loadTree(null, rootList, treeRequest.signal);
  void syncTerminals(treeRequest.signal);
  if (current) void revealCurrentFile(false);
}

function findTreeItem(container, entry) {
  const key = documentKey(entry);
  return Array.from(container.children).find((item) => item.dataset.document === key);
}

async function revealCurrentFile(expandHost = true) {
  const revision = ++revealRevision;
  if (!current || current.entry.type === 'terminal') {
    tree.style.removeProperty('--tree-reveal-space');
    return;
  }
  const { entry } = current;
  const { signal } = treeRequest;
  let container = tree.children[0];
  const isCurrent = () => revision === revealRevision && !signal.aborted;
  await loadTree(null, container, signal);
  if (!isCurrent()) return;
  const file = resolveEntryRoot(entry);
  if (!file || !matchesSource(file.remote ? 'remote' : 'local')) return;

  if (file.remote && file.host) {
    const group = Array.from(container.children).find((row) => row.dataset.host === file.host);
    if (!group || (!expandHost && group.lastElementChild.hidden)) return;
    setHostOpen(group, true);
    container = group.lastElementChild;
  }

  const parts = file.path.split('/');
  const paths = parts.slice(0, -1).map((_, index) => parts.slice(0, index + 1).join('/'));
  if (showRootFolders()) paths.unshift('');
  for (const path of paths) {
    const directory = { path, root: file.root, rootKey: file.rootKey };
    const item = findTreeItem(container, directory);
    if (!item?.children[1]) return;
    const [heading, children] = item.children;
    await setFolderOpen(directory, heading.firstElementChild, children, true, signal);
    container = children;
    if (!isCurrent() || container.closest('[hidden]')) return;
  }

  const row = findTreeItem(container, file)?.firstElementChild.firstElementChild;
  if (!row) return;
  row.setAttribute('aria-current', 'true');
  tree.style.removeProperty('--tree-reveal-space');
  const height = tree.clientHeight;
  const maxScroll = tree.scrollHeight - height;
  if (!height || !maxScroll) return;

  const rowBounds = row.getBoundingClientRect();
  const treeTop = tree.getBoundingClientRect().top + tree.clientTop;
  const targetScroll = tree.scrollTop + rowBounds.top - treeTop + (rowBounds.height - height) / 2;
  // Allow the last files in a long tree to reach the middle as well.
  if (targetScroll > maxScroll) {
    tree.style.setProperty('--tree-reveal-space', `${Math.ceil(targetScroll - maxScroll)}px`);
  }
  tree.scrollTop = targetScroll;
}

function setViewStatus(view, message, kind = '') {
  view.status = { message, kind };
  if (current === view) {
    const error = view.sourceEditor?.error;
    setStatus(error || message, error ? 'error' : kind);
  }
}

function remoteRoot(view) {
  const entry = view?.entry;
  if (entry?.remote) return roots.find(({ id, key }) => entry.rootKey ? key === entry.rootKey : id === entry.root);
}

function canWriteFile(view) {
  const root = remoteRoot(view);
  return Boolean(root?.online && root.fileWrite && root.writable);
}

function canUploadTo(mount) {
  return mount?.online === true && mount.writable === true && mount.fileUpload === true;
}

function canEditSource(view) {
  const entry = view?.entry;
  if (entry?.type === 'markdown') return !entry.remote || remoteRoot(view)?.writable === true;
  return remoteSourceTypes.has(entry?.type) && canWriteFile(view);
}

function syncMarkdownTools(view) {
  if (canEditSource(view) && !view.sourceEditor) {
    attachMarkdownEditor(view);
    connectMarkdownEditorFrame(view);
  }
  updateMarkdownTools(view);
  updateRemoteFileTools(view);
}

function updateMarkdownTools(view) {
  const editor = view?.sourceEditor;
  if (editor) {
    view.tab.dataset.dirty = String(editor.dirty);
    view.label.setAttribute('aria-description', editor.dirty ? '有未保存的修改' : '');
  }
  if (view !== current) return;
  const editable = canEditSource(view);
  markdownTools.hidden = !editor || (!editable && !editor.dirty && !editor.editing);
  if (markdownTools.hidden) return;
  editButton.setAttribute('aria-pressed', String(editor.editing));
  previewButton.setAttribute('aria-pressed', String(!editor.editing));
  const toggleTo = editor.editing ? previewButton : editButton;
  const selected = editor.editing ? editButton : previewButton;
  toggleTo.setAttribute('aria-keyshortcuts', 'F2');
  selected.removeAttribute('aria-keyshortcuts');
  editButton.disabled = (!editable && !editor.dirty) || Boolean(editor.busy);
  previewButton.disabled = (!editable && editor.dirty) || Boolean(editor.busy);
  saveButton.hidden = !editor.editing && !editor.dirty;
  saveButton.disabled = !editable || !editor.dirty || Boolean(editor.busy);
  revertButton.hidden = !editor.dirty;
  revertButton.disabled = !editable || Boolean(editor.busy);
  markdownState.dataset.dirty = String(editor.dirty);
  markdownState.textContent = editor.busy || (editor.dirty ? '未保存' : editor.saved ? '已保存' : '');
  setStatus(editor.error || view.status.message, editor.error ? 'error' : view.status.kind);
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
  documentBar.hidden = !view || view.entry.type === 'terminal';
  updatePdfTools(view);
  emptyView.hidden = !!view;
  for (const row of tree.querySelectorAll('.tree-row[aria-current]')) row.removeAttribute('aria-current');
  void revealCurrentFile();

  if (!view) {
    updateMarkdownTools(view);
    updateRemoteFileTools(view);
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
  const location = documentDirectory(entry);
  documentLocation.textContent = location;
  documentLocation.title = location;
  documentFormat.textContent = entry.type === 'terminal' ? 'SSH' : formats[entry.type] + (entry.remote ? ' · 只读' : '');
  syncMarkdownTools(view);
  setViewStatus(view, view.status.message, view.status.kind);
  if (focus) view.label.focus({ preventScroll: true });
  view.label.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  flushPreviewUpdate(view);
}

function closeView(view) {
  if (view.sourceEditor?.saving || view.officeSaving || (replacement?.view === view && replacement.saving)) {
    setViewStatus(view, '正在写入文件，请在保存完成后关闭标签。');
    return;
  }
  if ((view.sourceEditor?.dirty || hasUnsavedPreviewEdits(view) || hasPdfChanges(view) || view.officeDirty) &&
      !window.confirm('这个文件有未保存的编辑。关闭标签并放弃修改？')) return;
  const ordered = [...openViews.values()];
  const index = ordered.indexOf(view);
  const next = ordered[index + 1] ?? ordered[index - 1];
  const restoreFocus = view.tab.contains(document.activeElement);
  disposeView(view);
  if (current === view) selectView(next, true);
  else if (restoreFocus) current?.label.focus({ preventScroll: true });
}

function disposeView(view) {
  view.request.abort();
  view.sourceEditor?.dispose();
  view.editorObserver?.disconnect();
  if (view.pdfFrame) viewsByWindow.delete(view.pdfFrame.contentWindow);
  if (view.officeFrame) viewsByWindow.delete(view.officeFrame.contentWindow);
  viewsByWindow.delete(view.frame.contentWindow);
  openViews.delete(view.key);
  view.tab.remove();
  view.pane.remove();
}

function hasPdfChanges(view) {
  return view.pdfFrame?.contentDocument?.documentElement?.dataset.pdfDirty === 'true' || view.pdfDirty;
}

function updatePdfTools(view) {
  pdfEditButton.hidden = view?.entry.type !== 'pdf' || Boolean(view.pdfFrame);
  pdfEditButton.title = canWriteFile(view) ? '编辑并保存到远端（F2）' : '编辑 PDF 副本（F2）';
}

function updateRemoteFileTools(view) {
  const root = remoteRoot(view);
  remoteFileTools.hidden = !root?.fileWrite;
  if (view?.entry.remote) {
    documentFormat.textContent = formats[view.entry.type] + (root?.writable ? ' · 可编辑' : ' · 只读');
  }
  if (remoteFileTools.hidden) return;
  remoteDownload.href = urlFor('/api/remote-file', view.entry, { action: 'download' });
  const writable = canWriteFile(view);
  officeEditButton.hidden = !writable || !officeTypes.has(view.entry.type);
  officeEditButton.textContent = view.officeFrame ? '返回预览' : '编辑文档';
  remoteReplaceButton.hidden = !writable;
  remoteReplaceButton.disabled = Boolean(view.officeFrame || view.pdfFrame || view.sourceEditor?.dirty || view.sourceEditor?.editing);
  updatePdfTools(view);
}

function reloadDocumentPreview(view) {
  view.docxStarted = false;
  view.frame.src = view.frame.src;
}

function toggleOfficeEditor(view) {
  if (!canWriteFile(view) || !officeTypes.has(view.entry.type)) return;
  if (view.officeFrame) {
    view.officeFrame.contentWindow.postMessage({ type: 'office-editor-request-close' }, location.origin);
    return;
  }
  const editor = document.createElement('iframe');
  editor.className = 'document-frame';
  editor.title = '编辑 · ' + view.entry.name;
  editor.src = urlFor('/office-editor.html', view.entry, { type: view.entry.type });
  view.officeFrame = editor;
  view.frame.hidden = true;
  view.pane.append(editor);
  viewsByWindow.set(editor.contentWindow, view);
  updateRemoteFileTools(view);
  editor.focus({ preventScroll: true });
}

function updateReplaceDialog() {
  const ready = replacement?.revision && !replacement.saving;
  replaceSubmit.disabled = !ready || !replaceInput.files.length;
  replaceInput.disabled = Boolean(replacement?.saving);
  replaceCancel.disabled = Boolean(replacement?.saving);
}

async function openReplacement(view) {
  if (!canWriteFile(view) || remoteReplaceButton.disabled) return;
  const pending = { view, controller: new AbortController() };
  replacement = pending;
  document.querySelector('#replace-name').textContent = view.entry.path;
  replaceInput.value = '';
  replaceStatus.textContent = '正在读取原文件版本…';
  updateReplaceDialog();
  replaceDialog.showModal();
  try {
    const response = await checkResponse(await fetch(urlFor('/api/remote-file', view.entry, { action: 'version' }),
      { signal: pending.controller.signal, cache: 'no-store' }));
    const { revision } = await response.json();
    if (replacement !== pending) return;
    pending.revision = revision;
    replaceStatus.textContent = '';
    updateReplaceDialog();
  } catch (error) {
    if (replacement === pending) replaceStatus.textContent = error.message;
  }
}

remoteReplaceButton.addEventListener('click', () => { void openReplacement(current); });
officeEditButton.addEventListener('click', () => toggleOfficeEditor(current));
replaceInput.addEventListener('change', updateReplaceDialog);
replaceCancel.addEventListener('click', () => replaceDialog.close());
replaceDialog.addEventListener('cancel', (event) => {
  if (replacement?.saving) event.preventDefault();
});
replaceDialog.addEventListener('close', () => {
  replacement?.controller.abort();
  replacement = undefined;
});
replaceForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const pending = replacement;
  const file = replaceInput.files[0];
  if (!pending?.revision || !file || pending.saving) return;
  pending.saving = true;
  replaceStatus.textContent = '正在上传并检查原文件版本…';
  updateReplaceDialog();
  try {
    await checkResponse(await fetch(urlFor('/api/remote-file', pending.view.entry, { revision: pending.revision }), {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
      body: file, signal: pending.controller.signal,
    }));
    reloadDocumentPreview(pending.view);
    setViewStatus(pending.view, '远端文件已替换。');
    replaceDialog.close();
  } catch (error) {
    if (replacement === pending) replaceStatus.textContent = error.message;
  } finally {
    pending.saving = false;
    updateReplaceDialog();
  }
});

function updateUploadDialog() {
  const running = Boolean(upload?.running);
  uploadSubmit.disabled = running || !uploadInput.files.length;
  uploadInput.disabled = running;
  uploadCancel.disabled = running && upload.canceled;
  uploadCancel.textContent = running ? '取消上传' : '关闭';
}

function openUpload(directory, button, children) {
  const mount = remoteRoot({ entry: directory });
  if (!canUploadTo(mount) || uploadDialog.open || renameDialog.open) return;
  upload = { directory, button, children, controller: new AbortController(), running: false };
  document.querySelector('#upload-destination').textContent =
    mount.name + (directory.path ? ' / ' + directory.path : '');
  uploadInput.value = '';
  uploadStatus.textContent = '';
  uploadErrors.replaceChildren();
  uploadErrors.hidden = true;
  uploadProgress.hidden = true;
  updateUploadDialog();
  uploadDialog.showModal();
  return upload;
}

function cancelUpload() {
  if (!upload?.running) return uploadDialog.close();
  upload.canceled = true;
  updateUploadDialog();
  upload.controller.abort();
  upload.request?.abort();
}

function uploadFile(batch, file, relative) {
  const directory = batch.directory;
  const target = directory.path ? directory.path + '/' + relative : relative;
  return new Promise((resolve, reject) => {
    const request = new XMLHttpRequest();
    batch.request = request;
    request.open('POST', urlFor('/api/remote-file', { ...directory, path: target }, { action: 'upload' }));
    request.setRequestHeader('Content-Type', 'application/octet-stream');
    request.responseType = 'json';
    uploadProgress.max = file.size || 1;
    uploadProgress.value = 0;
    request.upload.addEventListener('progress', event => { uploadProgress.value = event.loaded; });
    request.addEventListener('load', () => {
      if (request.status >= 200 && request.status < 300 && request.response?.size === file.size) {
        uploadProgress.value = uploadProgress.max;
        resolve();
      } else {
        const message = request.status === 409 ? '同名文件已存在。' :
          request.response?.error ?? ('无法确认上传结果（HTTP ' + request.status + '）。');
        reject(new Error(message));
      }
    });
    request.addEventListener('error', () => reject(new Error('连接中断，无法确认上传结果。')));
    request.addEventListener('abort', () => reject(new DOMException('已取消上传', 'AbortError')));
    request.send(file);
  });
}

async function refreshUploadFolder({ directory, button, children }) {
  await treeLoads.get(children);
  if (!children.isConnected) {
    expandedFolders.add(documentKey(directory));
    refreshTree();
    return;
  }
  delete children.dataset.loaded;
  await setFolderOpen(directory, button, children, true, treeRequest.signal);
}

uploadInput.addEventListener('change', () => {
  uploadStatus.textContent = '';
  uploadErrors.replaceChildren();
  uploadErrors.hidden = true;
  updateUploadDialog();
});
uploadCancel.addEventListener('click', cancelUpload);
uploadDialog.addEventListener('cancel', event => {
  if (!upload?.running) return;
  event.preventDefault();
  cancelUpload();
});
uploadDialog.addEventListener('close', () => { upload = undefined; });
document.querySelector('#upload-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  await startUpload(upload, [...uploadInput.files].map(localFileItem));
});

function localFileItem(file) {
  return file ? { file, name: file.name } : undefined;
}

async function startUpload(batch, items) {
  if (!batch || batch.running || !items.length) return;
  batch.running = true;
  batch.canceled = false;
  if (batch.controller.signal.aborted) batch.controller = new AbortController();
  uploadErrors.replaceChildren();
  uploadErrors.hidden = true;
  updateUploadDialog();
  let completed = 0;
  let fileAttempts = 0;
  let directories = 0;
  let unavailable = false;
  let changed = false;

  async function transfer(item, parent = '') {
    const mount = remoteRoot({ entry: batch.directory });
    if (!canUploadTo(mount)) unavailable = true;
    if (batch.canceled || unavailable) return;
    const relative = parent ? parent + '/' + item.name : item.name;
    uploadProgress.hidden = true;
    try {
      if (item.source?.isDirectory) {
        if (!mount.fileManage) throw new Error('请更新远端节点以支持目录上传。');
        uploadStatus.textContent = '正在创建目录 · ' + relative;
        const directory = batch.directory;
        const path = directory.path ? directory.path + '/' + relative : relative;
        changed = true;
        await checkResponse(await fetch(urlFor('/api/remote-file', { ...directory, path }, { action: 'mkdir' }),
          { method: 'POST', signal: batch.controller.signal }));
        directories++;
        const reader = item.source.createReader();
        while (!batch.canceled && !unavailable) {
          const children = await new Promise((resolve, reject) => reader.readEntries(resolve, reject));
          if (!children.length) break;
          for (const source of children) {
            if (batch.canceled || unavailable) break;
            await transfer({ source, name: source.name }, relative);
          }
        }
      } else {
        uploadStatus.textContent = `正在上传第 ${++fileAttempts} 个文件 · ${relative}`;
        const file = item.file ?? await new Promise((resolve, reject) => item.source.file(resolve, reject));
        if (batch.canceled) return;
        changed = true;
        uploadProgress.hidden = false;
        await uploadFile(batch, file, relative);
        completed++;
      }
    } catch (error) {
      if (batch.canceled) return;
      const row = document.createElement('li');
      row.textContent = relative + ' · ' + error.message;
      uploadErrors.append(row);
      uploadErrors.hidden = false;
    } finally {
      batch.request = undefined;
    }
  }

  try {
    for (const item of items) {
      if (batch.canceled || unavailable) break;
      await transfer(item);
    }
    const outcome = batch.canceled ? '已停止上传。' : unavailable ? '目录当前不可上传。' : '';
    const failed = uploadErrors.childElementCount;
    uploadStatus.textContent = `${outcome}已上传 ${completed} 个文件${directories ? `，已处理 ${directories} 个目录` : ''}${failed ? `，${failed} 个失败` : ''}。`;
    if (changed) void refreshUploadFolder(batch);
  } finally {
    batch.running = false;
    uploadProgress.hidden = true;
    uploadInput.value = '';
    updateUploadDialog();
  }
}

function isUnder(path, parent) {
  return path === parent || path.startsWith(parent + '/');
}

function renamedPath(path, original, name) {
  const slash = original.path.lastIndexOf('/');
  return original.path.slice(0, slash + 1) + name + path.slice(original.path.length);
}

function renamedEntry(entry, original, name) {
  return { ...entry, ...recentEntry({ ...entry, path: renamedPath(entry.path, original, name) }) };
}

function affectedViews(entry) {
  const root = entry.rootKey ?? entry.root;
  return [...openViews.values()].filter(view => (view.entry.rootKey ?? view.entry.root) === root &&
    typeof view.entry.path === 'string' && isUnder(view.entry.path, entry.path));
}

function updateRenamedPaths(entry, name) {
  const root = entry.rootKey ?? entry.root;
  for (const key of expandedFolders) {
    const [folderRoot, path] = JSON.parse(key);
    if (folderRoot !== root || !isUnder(path, entry.path)) continue;
    expandedFolders.delete(key);
    expandedFolders.add(documentKey({ rootKey: root, path: renamedPath(path, entry, name) }));
  }
  recentPaths = recentPaths.map(item => (item.rootKey ?? item.root) === root && isUnder(item.path, entry.path)
    ? renamedEntry(item, entry, name) : item);
  saveRecentDocuments();

  const affected = new Set(affectedViews(entry));
  if (affected.size) {
    const old = [...openViews.values()];
    const selected = old.indexOf(current);
    const views = old.map(view => {
      if (!affected.has(view)) return view;
      const next = renamedEntry(view.entry, entry, name);
      const fragment = new URL(view.frame.src).hash;
      disposeView(view);
      return openView(documentKey(next), next, fragment, undefined, false);
    });
    openViews.clear();
    for (const view of views) {
      openViews.set(view.key, view);
      tabList.append(view.tab);
    }
    if (affected.has(current)) selectView(views[selected]);
  }
  refreshTree();
}

function openRename(entry) {
  if (renameDialog.open || uploadDialog.open) return;
  rename = { entry, saving: false };
  document.querySelector('#rename-location').textContent = documentDirectory(entry);
  renameStatus.textContent = '';
  renameInput.value = entry.name;
  renameSubmit.disabled = true;
  renameDialog.showModal();
  renameInput.focus();
  const dot = entry.type === 'directory' ? -1 : entry.name.lastIndexOf('.');
  renameInput.setSelectionRange(0, dot > 0 ? dot : entry.name.length);
}

renameInput.addEventListener('input', () => {
  renameStatus.textContent = '';
  renameSubmit.disabled = !renameInput.value.trim() || renameInput.value === rename?.entry.name;
});
renameCancel.addEventListener('click', () => renameDialog.close());
renameDialog.addEventListener('cancel', (event) => {
  if (rename?.saving) event.preventDefault();
});
renameDialog.addEventListener('close', () => { rename = undefined; });
document.querySelector('#rename-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const pending = rename;
  const name = renameInput.value;
  if (!pending || pending.saving || renameSubmit.disabled) return;
  const { entry } = pending;
  if (name === '.' || name === '..' || /[/\\\x00-\x1f]/.test(name)) {
    renameStatus.textContent = '请输入单个有效的文件或目录名称。';
    return;
  }
  if (affectedViews(renamedEntry(entry, entry, name)).length) {
    renameStatus.textContent = '请先关闭使用目标名称的标签。';
    return;
  }
  if (affectedViews(entry).some(view => view.sourceEditor?.editing || view.sourceEditor?.dirty || view.sourceEditor?.busy ||
      view.officeFrame || view.pdfFrame || hasUnsavedPreviewEdits(view) || hasPdfChanges(view))) {
    renameStatus.textContent = '请先保存或撤销相关标签中的修改，并返回预览。';
    return;
  }
  pending.saving = true;
  renameInput.disabled = renameSubmit.disabled = renameCancel.disabled = true;
  try {
    await checkResponse(await fetch(urlFor('/api/remote-file', entry, { action: 'rename', name }), { method: 'POST' }));
    renameDialog.close();
    updateRenamedPaths(entry, name);
    setStatus('已重命名为 ' + name);
  } catch (error) {
    renameStatus.textContent = error.message;
    renameInput.focus();
  } finally {
    pending.saving = false;
    renameInput.disabled = renameSubmit.disabled = renameCancel.disabled = false;
  }
});

function togglePdfEditor(view) {
  if (!view || view.entry.type !== 'pdf') return;
  if (view.pdfFrame) {
    view.pdfFrame.contentWindow.postMessage({ type: 'pdf-editor-request-close' }, location.origin);
    return;
  }
  const editor = document.createElement('iframe');
  editor.className = 'document-frame';
  editor.title = '编辑 PDF · ' + view.entry.name;
  editor.src = urlFor('/pdf-editor.html', view.entry, canWriteFile(view) ? { writeback: '1' } : undefined) + new URL(view.frame.src).hash;
  view.pdfFrame = editor;
  view.frame.hidden = true;
  view.pane.append(editor);
  viewsByWindow.set(editor.contentWindow, view);
  updatePdfTools(view);
  updateRemoteFileTools(view);
  editor.focus({ preventScroll: true });
}

pdfEditButton.addEventListener('click', () => togglePdfEditor(current));
window.addEventListener('keydown', event => {
  const view = current;
  if (event.key !== 'F2' || event.ctrlKey || event.altKey || event.metaKey ||
      event.shiftKey || event.isComposing || event.defaultPrevented || document.querySelector('#file-search').open ||
      replaceDialog.open || uploadDialog.open || renameDialog.open || menuTrigger) return;
  const pdf = view?.entry.type === 'pdf';
  if (!pdf && !(canWriteFile(view) && officeTypes.has(view?.entry.type))) return;
  event.preventDefault();
  if (!event.repeat) {
    if (pdf) togglePdfEditor(view);
    else toggleOfficeEditor(view);
  }
}, true);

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
  label.title = `${documentDirectory(entry)} / ${entry.name}`;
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
  if ((roots.length > 1 || entry.remote) && entry.rootName) {
    const source = document.createElement('span');
    source.className = 'document-tab-source';
    source.textContent = entry.rootName;
    label.append(source);
  }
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

function connectRemoteMarkdown(view) {
  const document = view.frame.contentDocument;
  if (!document) return;
  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const link = event.target.closest?.('a[data-document-path]');
    if (!link) return;
    const { documentPath: path, documentType: type } = link.dataset;
    if (!Object.hasOwn(formats, type)) return;
    event.preventDefault();
    const { root, rootKey, rootName } = view.entry;
    const entry = { name: path.split('/').at(-1), path, type, root, rootKey, rootName, remote: true };
    openDocument(entriesByPath.get(documentKey(entry)) ?? entry, link.hash);
  });
}

function connectMarkdownEditorFrame(view) {
  const doc = view.frame.contentDocument;
  if (!doc || view.editorDocument === doc) return;
  view.editorDocument = doc;
  doc.addEventListener('keydown', event => handleMarkdownShortcut(event, view), true);
  doc.addEventListener('contextmenu', event => {
    if (view.sourceEditor.dirty) event.stopImmediatePropagation();
  }, true);
}

function attachMarkdownEditor(view) {
  const { entry, pane, frame } = view;
  view.sourceEditor = createMarkdownEditor({
    pane, frame, name: entry.name, active: () => current === view && !view.request.signal.aborted,
    request: async (payload) => {
      if (!canEditSource(view)) throw new Error('远端目录当前不可编辑。');
      const init = { signal: view.request.signal, cache: 'no-store' };
      if (payload) Object.assign(init, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
      });
      const route = entry.type === 'markdown' ? '/api/markdown' : '/api/remote-text';
      const result = await (await checkResponse(await fetch(urlFor(route, entry), init))).json();
      if (entry.remote && !payload) view.remotePreviewStale = true;
      return result;
    },
    onChange: () => { updateMarkdownTools(view); updateRemoteFileTools(view); flushPreviewUpdate(view); },
    onSaved: (text) => {
      if (entry.remote) {
        view.remotePreviewStale = true;
      } else {
        if (view.pendingHtml?.markdown?.replace(/\r\n?/g, '\n') !== text) view.pendingHtml = undefined;
        void postMarkdown(view, 'refreshPreview');
      }
    },
  });
}

export function openDocument(entry, fragment = '') {
  if (!Object.hasOwn(formats, entry.type)) return;
  rememberDocument(entry);
  openView(documentKey(entry), entry, fragment);
}

function openTerminal(node) {
  const src = new URL('/', terminalOrigin);
  src.searchParams.set('node', node.id);
  openView('ssh:' + node.id, { ...node, type: 'terminal' }, '', src.href);
}

function openView(key, entry, fragment, terminalUrl, activate = true) {
  const existing = openViews.get(key);
  if (activate) showFolders(false);
  if (existing) {
    if (!activate) return existing;
    if (terminalUrl && existing.frame.src !== terminalUrl) existing.frame.src = terminalUrl;
    selectView(existing, true);
    if (terminalUrl) existing.frame.focus();
    if (fragment) {
      try { existing.frame.contentWindow.location.hash = fragment; } catch {}
    }
    return existing;
  }
  const id = ++nextTabId;
  const { tab, label, close } = createTab(entry, id);
  const pane = document.createElement('div');
  pane.id = `panel-${id}`;
  pane.className = 'document-pane';
  pane.hidden = pane.inert = !activate;
  pane.setAttribute('role', 'tabpanel');
  pane.setAttribute('aria-labelledby', label.id);
  const frame = document.createElement('iframe');
  frame.className = 'document-frame';
  frame.title = `${terminalUrl ? 'SSH 终端' : formats[entry.type]} · ${entry.name}`;
  const view = {
    key, entry, frame, pane, tab, label,
    request: new AbortController(),
    absolutePath: entry.absolutePath,
    status: { message: '正在打开…', kind: '' },
  };

  if (terminalUrl) {
    frame.referrerPolicy = 'no-referrer';
    frame.allow = 'clipboard-read; clipboard-write';
    frame.setAttribute('sandbox', 'allow-scripts allow-forms allow-same-origin');
    frame.src = terminalUrl;
    view.status.message = '';
  } else if (entry.type === 'docx') {
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.src = '/docx.html';
  } else {
    const preview = entry.type === 'xlsx' ? '/xlsx.html' : entry.type === 'file' ? '/view/remote-file' :
      ['json', 'jsonl', 'xmind'].includes(entry.type) ? '/formats.html' : `/view/${entry.type}`;
    frame.src = urlFor(preview, entry, preview === '/formats.html' ? { type: entry.type } : undefined) + fragment;
    frame.addEventListener('load', () => {
      if (entry.type !== 'markdown' || !view.markdownReady) setViewStatus(view, '');
      if (entry.remote && entry.type === 'markdown') connectRemoteMarkdown(view);
      if (entry.remote && !frame.hasAttribute('srcdoc')) {
        view.displayedPreview = undefined;
        flushPreviewUpdate(view);
      }
      if (view.sourceEditor) connectMarkdownEditorFrame(view);
    });
  }

  label.addEventListener('click', () => selectView(view));
  close.addEventListener('click', () => closeView(view));
  pane.append(frame);
  tabList.append(tab);
  viewer.append(pane);
  openViews.set(key, view);
  if (!terminalUrl) viewsByWindow.set(frame.contentWindow, view);
  if (activate) selectView(view, true);
  if (terminalUrl) frame.focus();
  return view;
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
    await checkResponse(await fetch(urlFor('/api/markdown', view.entry), {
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
    const response = await checkResponse(await fetch(urlFor('/api/document', view.entry), { signal: view.request.signal }));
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
  if (current !== view || view.sourceEditor?.editing) return;
  if (view.entry.remote) {
    if (!view.sourceEditor) return;
    const preview = view.frame.contentDocument?.querySelector('main[data-for="preview"]');
    const draft = view.sourceEditor?.previewUpdate;
    if (draft) {
      if (view.displayedPreview !== draft) {
        view.displayedPreview = draft;
        if (preview && !view.frame.hasAttribute('srcdoc')) {
          preview.innerHTML = draft.html;
        } else {
          view.frame.srcdoc = '<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" ' +
            'content="default-src \'none\'; style-src \'self\'"><link rel="stylesheet" href="/remote-markdown.css">' + draft.html;
        }
      }
    } else if (view.remotePreviewStale || view.displayedPreview) {
      view.remotePreviewStale = false;
      view.displayedPreview = undefined;
      if (view.frame.hasAttribute('srcdoc')) view.frame.removeAttribute('srcdoc');
      else view.frame.contentWindow.location.reload();
    }
    return;
  }
  if (view.entry.type !== 'markdown') return;
  const update = view.sourceEditor?.previewUpdate ?? view.pendingHtml;
  if (!view.markdownReady || !update || view.displayedPreview === update) return;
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
  view.displayedPreview = update;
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
  let { root, rootName, rootKey } = view.entry;
  if (href.startsWith('/files/') || (parsed.origin === location.origin && parsed.pathname.startsWith('/files/'))) {
    target = decodePath(parsed.pathname.slice('/files/'.length));
    const source = parsed.searchParams.get('root');
    if (source !== null && source !== root && source !== rootKey) {
      const directory = roots.find(({ id, key }) => id === source || key === source);
      if (!directory && roots.length > 0) return;
      root = directory?.id ?? source;
      rootName = directory?.name;
      rootKey = directory?.key;
    }
  } else if (parsed.protocol === 'file:' || /^[a-z]:\//i.test(href)) {
    let native = decodePath(parsed.pathname);
    if (parsed.protocol !== 'file:') native = href.slice(0, 2) + native;
    else if (parsed.host) native = `//${parsed.host}${native}`;
    else native = native.replace(/^\/(?=[a-z]:\/)/i, '');
    const absolute = view.absolutePath?.replaceAll('\\', '/');
    const rootPath = absolute?.slice(0, absolute.length - view.entry.path.length);
    if (!rootPath || !normalizedFilePath(native).startsWith(normalizedFilePath(rootPath))) return;
    target = native.slice(rootPath.length);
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
  const entry = { name, path, type, root, rootName, rootKey };
  if (type) openDocument(entriesByPath.get(documentKey(entry)) ?? entry);
  else {
    const params = new URLSearchParams();
    const directory = rootKey ?? root;
    if (directory !== undefined) params.set('root', directory);
    window.open(`/files/${segments.map(encodeURIComponent).join('/')}${params.size ? `?${params}` : ''}`, '_blank', 'noopener');
  }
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
  if (event.origin !== location.origin) return;
  if (view.officeFrame?.contentWindow === event.source) {
    if (event.data.type === 'office-editor-dirty') {
      view.officeDirty = event.data.dirty === true;
      view.tab.dataset.dirty = String(view.officeDirty);
    } else if (event.data.type === 'office-editor-saving') {
      view.officeSaving = event.data.saving === true;
    } else if (event.data.type === 'office-editor-saved') {
      reloadDocumentPreview(view);
      setViewStatus(view, '已保存到远端。');
    } else if (event.data.type === 'office-editor-close') {
      viewsByWindow.delete(event.source);
      view.officeFrame.remove();
      view.officeFrame = undefined;
      view.officeDirty = false;
      view.officeSaving = false;
      view.tab.dataset.dirty = 'false';
      view.frame.hidden = false;
      if (current === view) {
        updateRemoteFileTools(view);
        officeEditButton.focus({ preventScroll: true });
      }
    }
    return;
  }
  if (view.pdfFrame?.contentWindow === event.source) {
    if (event.data.type === 'pdf-editor-state') {
      view.pdfDirty = event.data.dirty === true;
      view.tab.dataset.dirty = String(view.pdfDirty);
    } else if (event.data.type === 'pdf-editor-saved') {
      reloadDocumentPreview(view);
      setViewStatus(view, '已保存到远端。');
    } else if (event.data.type === 'pdf-editor-close') {
      viewsByWindow.delete(event.source);
      view.pdfFrame.remove();
      view.pdfFrame = undefined;
      view.pdfDirty = false;
      view.tab.dataset.dirty = 'false';
      view.frame.hidden = false;
      if (current === view) {
        updatePdfTools(view);
        updateRemoteFileTools(view);
        pdfEditButton.focus({ preventScroll: true });
      }
    }
    return;
  }
  const { command, args } = event.data;
  if (current === view && command === '__serverAppShortcut') {
    if (args?.[0] === 'open-file-picker') document.dispatchEvent(new CustomEvent('document-search-request'));
    else if (args?.[0] === 'close-tab') closeView(view);
    return;
  }
  if (view.entry.type !== 'markdown' || view.entry.remote) return;
  if (command === 'webviewFinishLoading') {
    connectMarkdownEditorFrame(view);
    if (!view.absolutePath && typeof args?.[0]?.uri === 'string') view.absolutePath = args[0].uri;
    view.markdownReady = true;
    view.displayedPreview = undefined;
    if (view.sourceEditor?.previewUpdate || view.pendingHtml) flushPreviewUpdate(view);
    else if (eventsConnected) void postMarkdown(view, 'refreshPreview');
  } else if (command === 'updateMarkdown' && typeof args?.[1] === 'string') {
    if (view.sourceEditor?.dirty) {
      setViewStatus(view, '请先保存或撤销源码编辑中的修改。', 'error');
      return;
    }
    setViewStatus(view, '正在保存…');
    void postMarkdown(view, command, args[1]);
  } else if (current === view && command === 'clickTagA' && typeof args?.[0]?.href === 'string') {
    try { localLink(view, args[0].href); } catch { setViewStatus(view, '无法打开此链接。', 'error'); }
  }
});

function editSource(view) {
  if (view.frame.contentDocument?.querySelector('.markdown-editor')) {
    setViewStatus(view, '请先保存或关闭预览中的编辑框，再切换到源码编辑。');
    return;
  }
  void view.sourceEditor.edit();
}

function handleMarkdownShortcut(event, view) {
  if (!view?.sourceEditor || view !== current || document.querySelector('#file-search').open ||
      replaceDialog.open || uploadDialog.open || renameDialog.open || menuTrigger ||
      event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
  const modified = event.ctrlKey || event.metaKey;
  const toggle = event.key === 'F2' && !modified;
  const save = modified && (event.key.toLowerCase() === 's' || event.key === 'Enter');
  if (!toggle && !save) return;
  if (view.frame.contentDocument?.querySelector('.markdown-editor')) return;
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  if (save) void view.sourceEditor.save(event.key === 'Enter');
  else if (view.sourceEditor.editing) void view.sourceEditor.preview();
  else editSource(view);
}

editButton.addEventListener('click', () => { if (current?.sourceEditor) editSource(current); });
previewButton.addEventListener('click', () => { void current?.sourceEditor?.preview(); });
saveButton.addEventListener('click', () => { void current?.sourceEditor?.save(); });
revertButton.addEventListener('click', () => { void current?.sourceEditor?.revert(); });
window.addEventListener('keydown', event => handleMarkdownShortcut(event, current), true);
window.addEventListener('beforeunload', event => {
  if (replacement?.saving || upload?.running || rename?.saving || [...openViews.values()].some(view => view.sourceEditor?.dirty || view.sourceEditor?.saving ||
      view.officeDirty || view.officeSaving || hasUnsavedPreviewEdits(view) || hasPdfChanges(view))) {
    event.preventDefault();
    event.returnValue = '';
  }
});

window.addEventListener('keydown', (event) => {
  if (!current || document.querySelector('#file-search').open || uploadDialog.open || renameDialog.open ||
      menuTrigger || event.defaultPrevented || event.isComposing ||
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
    if (view.entry.type === 'markdown' && !view.entry.remote) setViewStatus(view, '正在重新连接 Markdown 预览…');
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

setupSidebarSplitter();
try {
  const preference = localStorage.getItem(sourceStorageKey);
  if (['local', 'remote'].includes(preference)) selectSource(preference);
} catch {
  // Storage is optional.
}
sourceFilter.addEventListener('click', (event) => {
  const button = event.target.closest('button[data-source]');
  if (!button || button.dataset.source === selectedSource) return;
  selectSource(button.dataset.source);
  try { localStorage.setItem(sourceStorageKey, selectedSource); } catch { /* Session-only selection. */ }
});
showRecentDocuments();
refreshTree();

let remoteStatusPending = false;
async function syncRemoteRoots() {
  if (document.hidden || remoteStatusPending) return;
  const request = treeRequest;
  remoteStatusPending = true;
  const terminals = syncTerminals(request.signal);
  try {
    const response = await checkResponse(await fetch('/api/remote-status', { signal: request.signal }));
    const { roots: remote } = await response.json();
    if (request.signal.aborted) return;
    const known = roots.filter((root) => root.remote);
    if (JSON.stringify(remote) !== JSON.stringify(known)) refreshTree();
  } catch {
    // The existing tree remains available during a transient service restart.
  } finally {
    await terminals;
    remoteStatusPending = false;
  }
}

setInterval(syncRemoteRoots, 5_000);
document.addEventListener('visibilitychange', syncRemoteRoots);
