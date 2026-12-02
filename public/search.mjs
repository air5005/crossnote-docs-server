import { openDocument } from './app.mjs';

const dialog = document.querySelector('#file-search');
const input = document.querySelector('#file-search-input');
const results = document.querySelector('#file-search-results');
const message = document.querySelector('#file-search-message');
const labels = { markdown: 'MD', pdf: 'PDF', docx: 'W', xlsx: 'XL', json: '{}', jsonl: '{}', xmind: 'XM', file: 'F' };
let matches = [];
let selected = -1;
let pending;
let timer;

function cancelSearch() {
  clearTimeout(timer);
  pending?.abort();
  pending = undefined;
}

function select(index, scroll = false) {
  results.children[selected]?.setAttribute('aria-selected', 'false');
  selected = index;
  const option = results.children[selected];
  if (!option) {
    input.removeAttribute('aria-activedescendant');
    return;
  }
  option.setAttribute('aria-selected', 'true');
  input.setAttribute('aria-activedescendant', option.id);
  if (scroll) option.scrollIntoView({ block: 'nearest' });
}

function render(entries, status, hasMore = false) {
  matches = entries;
  results.replaceChildren(...entries.map((entry, index) => {
    const option = document.createElement('li');
    option.className = 'search-option';
    option.id = `file-result-${index}`;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    option.title = [entry.rootName, entry.path].filter(Boolean).join(' / ');

    const icon = document.createElement('span');
    icon.className = 'tree-icon';
    icon.dataset.type = entry.type;
    icon.textContent = labels[entry.type];
    icon.setAttribute('aria-hidden', 'true');
    const detail = document.createElement('span');
    detail.className = 'search-option-detail';
    const name = document.createElement('strong');
    name.textContent = entry.name;
    const path = document.createElement('span');
    path.className = 'search-option-path';
    const folder = entry.path.slice(0, Math.max(0, entry.path.lastIndexOf('/')));
    path.textContent = [entry.rootName, folder].filter(Boolean).join(' / ') || '根目录';
    detail.append(name, path);
    option.append(icon, detail);
    option.addEventListener('click', () => choose(index));
    return option;
  }));
  selected = -1;
  const hasMatches = entries.length > 0;
  results.hidden = !hasMatches;
  input.setAttribute('aria-expanded', String(hasMatches));
  select(hasMatches ? 0 : -1);
  message.textContent = hasMore ? `${status}，请缩小查找范围。` : status;
}

async function search(query, controller) {
  try {
    const params = new URLSearchParams({ q: query });
    const response = await fetch(`/api/search?${params}`, { signal: controller.signal });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { entries, hasMore } = await response.json();
    if (controller.signal.aborted || !dialog.open) return;
    render(entries, entries.length ? `${entries.length} 个匹配文件` : '没有找到匹配的文件。', hasMore);
  } catch (error) {
    if (!controller.signal.aborted && dialog.open) render([], `查找失败，请重试（${error.message}）。`);
  } finally {
    if (pending === controller) results.removeAttribute('aria-busy');
  }
}

function updateSearch() {
  cancelSearch();
  const query = input.value.trim();
  if (!query) {
    results.removeAttribute('aria-busy');
    render([], '输入文件名或路径开始查找。');
    return;
  }
  render([], '正在查找…');
  results.setAttribute('aria-busy', 'true');
  const controller = new AbortController();
  pending = controller;
  timer = setTimeout(() => { void search(query, controller); }, 100);
}

function choose(index) {
  const entry = matches[index];
  if (!entry) return;
  dialog.close();
  openDocument(entry);
}

function openSearch() {
  if (!dialog.open && document.querySelector('dialog[open]')) return;
  if (!dialog.open) {
    dialog.showModal();
    updateSearch();
  }
  input.focus();
  input.select();
}

input.addEventListener('compositionstart', () => {
  cancelSearch();
  results.removeAttribute('aria-busy');
  render([], '输入文件名或路径开始查找。');
});
input.addEventListener('compositionend', updateSearch);
input.addEventListener('input', (event) => {
  if (!event.isComposing) updateSearch();
});
input.addEventListener('keydown', (event) => {
  if (event.isComposing || !matches.length) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    const step = event.key === 'ArrowDown' ? 1 : -1;
    select((selected + step + matches.length) % matches.length, true);
  } else if (event.key === 'Enter') {
    event.preventDefault();
    choose(selected);
  }
});

document.querySelector('#open-file-search').addEventListener('click', openSearch);
document.querySelector('#open-empty-search').addEventListener('click', openSearch);
document.querySelector('#close-file-search').addEventListener('click', () => dialog.close());
document.addEventListener('document-search-request', openSearch);
dialog.addEventListener('close', () => {
  if (!dialog.open) cancelSearch();
});
window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'p') {
    event.preventDefault();
    openSearch();
  }
});
