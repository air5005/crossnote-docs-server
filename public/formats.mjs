import { readJsonlPage } from './jsonl-reader.mjs';

const maxMapBytes = 32 * 1024 * 1024;
const maxTextBytes = 16 * 1024 * 1024;
const maxPrettyChars = 32 * 1024 * 1024;
const maxTopics = 10_000;
const maxDepth = 80;

export function formatJsonSource(source, maxChars = maxPrettyChars) {
  JSON.parse(source);
  const tokens = /"(?:[^"\\]|\\[\s\S])*"|[{}\[\],:]|[^\s{}\[\],:"]+/g;
  const pieces = [];
  let previous;
  let depth = 0;
  let newline = false;
  let length = 0;
  let chunk = '';

  for (const [token] of source.matchAll(tokens)) {
    const opens = token === '{' || token === '[';
    const closes = token === '}' || token === ']';
    if (closes) {
      depth--;
      newline = previous !== '{' && previous !== '[';
    }
    const indent = newline ? `\n${'  '.repeat(Math.min(depth, 40))}` : '';
    const piece = `${indent}${token}${token === ':' ? ' ' : ''}`;
    length += piece.length;
    if (length > maxChars) return null;
    if (chunk.length >= 64 * 1024) {
      pieces.push(chunk);
      chunk = '';
    }
    chunk += piece;
    if (opens) depth++;
    newline = opens || token === ',';
    previous = token;
  }
  pieces.push(chunk);
  return pieces.join('');
}

function normalizeWorkbook(sheets, readSheet, readTopic) {
  let total = 0;
  function normalize(topic, depth) {
    if (++total > maxTopics || depth > maxDepth) throw new Error('导图主题数量或层级超过预览限制。');
    const { title, children } = readTopic(topic);
    return {
      title: title || '未命名主题',
      children: children.map((child) => normalize(child, depth + 1)),
    };
  }

  const result = sheets.flatMap((sheet) => {
    const { title, root } = readSheet(sheet);
    return root ? [{ title, root: normalize(root, 0) }] : [];
  });
  if (!result.length) throw new Error('未找到可以显示的 XMind 工作表。');
  return result;
}

export function parseXMindJson(source) {
  const data = JSON.parse(source);
  const sheets = Array.isArray(data) ? data : data?.sheets;
  if (!Array.isArray(sheets)) throw new Error('未识别 XMind 工作表结构。');
  return normalizeWorkbook(sheets, (sheet) => ({
    title: typeof sheet?.title === 'string' ? sheet.title : '',
    root: sheet?.rootTopic && typeof sheet.rootTopic === 'object' ? sheet.rootTopic : null,
  }), (topic) => {
    const groups = topic?.children;
    const children = groups && typeof groups === 'object' ? Object.values(groups) : [];
    return {
      title: typeof topic?.title === 'string' ? topic.title : '',
      children: children.flatMap((group) => Array.isArray(group)
        ? group.filter((item) => item && typeof item === 'object') : []),
    };
  });
}

export function parseXMindXml(source, Parser = globalThis.DOMParser) {
  if (/<!DOCTYPE\b/i.test(source)) throw new Error('此 XML 文档类型声明无法预览。');
  const xml = new Parser().parseFromString(source, 'application/xml');
  const root = xml.documentElement;
  if (root?.localName !== 'xmap-content' || xml.querySelector?.('parsererror')) {
    throw new Error('未识别 XMind XML 导图。');
  }
  const named = (element, name) => Array.from(element?.children ?? []).filter((child) => child.localName === name);
  const title = (element) => named(element, 'title')[0]?.textContent ?? '';
  return normalizeWorkbook(named(root, 'sheet'), (sheet) => ({
    title: title(sheet), root: named(sheet, 'topic')[0],
  }), (topic) => ({
    title: title(topic),
    children: named(topic, 'children').flatMap((container) => named(container, 'topics'))
      .flatMap((group) => named(group, 'topic')),
  }));
}

async function readBytes(response, limit, tooLarge) {
  if (Number(response.headers.get('Content-Length')) > limit) {
    await response.body.cancel();
    throw new Error(tooLarge);
  }
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) {
      await reader.cancel();
      throw new Error(tooLarge);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

function decodeText(bytes) {
  const first = bytes[0];
  const second = bytes[1];
  if (first === 0xff && second === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (first === 0xfe && second === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  return new TextDecoder('utf8', { fatal: true }).decode(bytes);
}

function readMapEntry(entry) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const stream = entry.internalStream('uint8array');
    stream.on('data', (chunk) => {
      if (size > maxTextBytes) return;
      size += chunk.byteLength;
      if (size > maxTextBytes) {
        stream.pause();
        reject(new Error('解压后的导图内容超过 16 MiB。'));
        return;
      }
      chunks.push(chunk);
    }).on('error', reject).on('end', () => {
      if (size > maxTextBytes) return;
      try {
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        resolve(decodeText(bytes));
      } catch (error) {
        reject(error);
      }
    }).resume();
  });
}

export async function readXMindArchive(bytes, zip = globalThis.JSZip) {
  const archive = await zip.loadAsync(bytes);
  const json = archive.file('content.json');
  if (json) return parseXMindJson(await readMapEntry(json));
  const xml = archive.file('content.xml');
  if (xml) return parseXMindXml(await readMapEntry(xml));
  throw new Error('压缩包中缺少 XMind 导图内容。');
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(text, action) {
  const control = element('button', '', text);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function wrapButton(preview) {
  const wrap = button('自动换行', () => {
    wrap.setAttribute('aria-pressed', String(preview.classList.toggle('is-wrapped')));
  });
  wrap.setAttribute('aria-pressed', 'false');
  return wrap;
}

function showJson(source, toolbar, content, status) {
  const preview = element('pre', 'json-source');
  content.append(preview);
  let formatted;
  try {
    formatted = formatJsonSource(source);
    if (formatted === null) status.textContent = '格式化结果过大，已显示原文。';
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    status.textContent = 'JSON 格式无效，已显示原文。';
  }
  preview.textContent = formatted ?? source;
  status.hidden = formatted !== undefined && formatted !== null;
  if (formatted !== undefined && formatted !== null) {
    let pretty = true;
    const mode = button('显示原文', () => {
      pretty = !pretty;
      preview.textContent = pretty ? formatted : source;
      mode.textContent = pretty ? '显示原文' : '格式化';
    });
    toolbar.append(mode);
  }
  toolbar.append(wrapButton(preview));
}

class JsonlFileShrank extends Error {}

function jsonlRangeReader(url) {
  let snapshotSize;
  return async (start, end) => {
    // Appends are common in logs. Keep earlier page cursors within the size seen on opening.
    if (snapshotSize !== undefined) end = Math.min(end, snapshotSize - 1);
    const response = await fetch(url, { headers: { Range: `bytes=${start}-${end}` }, cache: 'no-store' });
    const range = response.headers.get('Content-Range');
    const empty = response.status === 416 && range === 'bytes */0' ||
      response.status === 200 && response.headers.get('Content-Length') === '0';
    if (empty) {
      await response.body?.cancel();
      if (snapshotSize > 0) throw new JsonlFileShrank('文件已缩短，请从头读取。');
      return { bytes: new Uint8Array(), total: 0 };
    }
    if (!response.ok) {
      if (response.status === 416 && snapshotSize !== undefined) {
        await response.body?.cancel();
        throw new JsonlFileShrank('文件范围已改变，请从头读取。');
      }
      const message = await readBytes(response, 8192, '无法读取错误信息。')
        .then((bytes) => JSON.parse(decodeText(bytes))).catch(() => ({}));
      throw new Error(message?.error ?? `读取文档失败（HTTP ${response.status}）。`);
    }
    const parts = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    const total = Number(parts?.[3]);
    if (response.status !== 206 || !parts || !Number.isSafeInteger(total) ||
        Number(parts[1]) !== start || Number(parts[2]) !== Math.min(end, total - 1) || total <= start) {
      await response.body?.cancel();
      throw new Error('服务返回的文件分段无效，请刷新后重试。');
    }
    if (total < snapshotSize) {
      await response.body?.cancel();
      throw new JsonlFileShrank('文件已缩短，请从头读取。');
    }
    const size = Number(parts[2]) - start + 1;
    const declared = response.headers.get('Content-Length');
    if (declared !== null && Number(declared) !== size) {
      await response.body?.cancel();
      throw new Error('文件分段长度与请求范围不符，请重试。');
    }
    const bytes = await readBytes(response, size, '分段长度超出了请求范围。');
    if (bytes.length !== size) throw new Error('文件分段未完整传输，请重试。');
    snapshotSize ??= total;
    return { bytes, total: snapshotSize };
  };
}

async function showJsonLines(url, toolbar, content, status) {
  const records = element('ol', 'jsonl-records');
  const range = element('output');
  const cursors = [undefined];
  let readRange = jsonlRangeReader(url);
  let pageIndex = 0;
  let page;
  let lineCount;
  let failedIndex;
  let restart = false;
  let pretty = false;
  const previous = button('上一页', () => loadPage(pageIndex - 1));
  const next = button('下一页', () => loadPage(pageIndex + 1));
  const retry = button('重试', () => {
    if (restart) {
      readRange = jsonlRangeReader(url);
      cursors.length = 1;
      lineCount = undefined;
      page = undefined;
      pageIndex = 0;
      range.value = '';
      records.replaceChildren();
    }
    void loadPage(restart ? 0 : failedIndex);
  });
  const mode = button('格式化本页', () => {
    pretty = !pretty;
    mode.textContent = pretty ? '显示原文' : '格式化本页';
    renderPage();
  });

  function renderPage() {
    const { startLine, lines, startsMidLine, endsMidLine } = page;
    let remaining = maxPrettyChars;
    records.start = startLine;
    records.replaceChildren(...lines.map((line, i) => {
      const row = element('li');
      let text = line;
      try {
        const continued = i === 0 && startsMidLine;
        const continues = i === lines.length - 1 && endsMidLine;
        if (continued || continues) {
          const note = [continued && '接上页', continues && '下页继续'].filter(Boolean).join('，');
          row.append(element('small', 'jsonl-note', `超长行（${note}）`));
        } else if (pretty) {
          const formatted = formatJsonSource(line, remaining);
          if (formatted !== null) {
            text = formatted;
            remaining -= formatted.length;
          } else {
            row.append(element('small', 'jsonl-note', '格式化结果过大，已显示原文。'));
          }
        } else {
          JSON.parse(line);
        }
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        row.append(element('small', 'jsonl-error', '无效 JSON'));
      }
      row.append(element('pre', 'json-source', text));
      return row;
    }));
    const endLine = startLine + lines.length - 1;
    const label = startLine === endLine ? `第 ${startLine} 行` : `第 ${startLine}–${endLine} 行`;
    range.value = lineCount === undefined ? label : `${label} / 共 ${lineCount} 行`;
    content.scrollTo(0, 0);
  }

  async function loadPage(index) {
    previous.disabled = next.disabled = mode.disabled = true;
    retry.hidden = true;
    status.hidden = false;
    delete status.dataset.error;
    status.textContent = '正在读取本页…';
    try {
      const result = await readJsonlPage(readRange, cursors[index]);
      page = result;
      pageIndex = index;
      if (!page.lines.length) {
        toolbar.hidden = true;
        status.textContent = 'JSONL 文件为空。';
        return;
      }
      if (page.next) cursors[index + 1] = page.next;
      else lineCount = page.startLine + page.lines.length - 1;
      renderPage();
      status.hidden = true;
    } catch (error) {
      restart = error instanceof JsonlFileShrank;
      failedIndex = index;
      retry.textContent = restart ? '从头读取' : '重试';
      retry.hidden = false;
      status.dataset.error = 'true';
      status.textContent = `无法读取此页。${error.message}`;
    } finally {
      previous.disabled = !page || pageIndex === 0;
      next.disabled = !page?.next;
      mode.disabled = !page?.lines.length;
    }
  }

  content.append(records);
  toolbar.append(previous, range, next, mode, wrapButton(records), retry);
  toolbar.hidden = false;
  await loadPage(0);
}

function renderBranch({ title, children }) {
  const branch = element('div', 'mind-branch');
  const card = element('div', 'mind-card');
  branch.append(card);
  card.append(element('span', 'mind-card-label', title));
  if (!children.length) return branch;

  const branches = element('div', 'mind-children');
  let expanded = true;
  const toggle = button('−', () => {
    expanded = !expanded;
    branches.hidden = !expanded;
    updateToggle();
  });
  toggle.className = 'mind-card-toggle';
  function updateToggle() {
    toggle.textContent = expanded ? '−' : '+';
    toggle.setAttribute('aria-expanded', String(expanded));
    toggle.setAttribute('aria-label', `${expanded ? '折叠' : '展开'} ${title}`);
  }
  updateToggle();
  for (const child of children) branches.append(renderBranch(child));
  card.append(toggle);
  branch.append(branches);
  return branch;
}

function showMap(sheets, toolbar, content, status) {
  const graph = element('div', 'mind-map');
  const select = element('select');
  const label = element('label', '', '工作表');
  label.append(select);
  sheets.forEach((sheet, index) => {
    const option = element('option', '', sheet.title || `工作表 ${index + 1}`);
    option.value = String(index);
    select.append(option);
  });
  const showSheet = () => {
    graph.replaceChildren(renderBranch(sheets[Number(select.value) || 0].root));
    content.scrollTo(0, 0);
  };
  select.addEventListener('change', showSheet);
  content.append(graph);
  showSheet();

  let zoom = 100;
  const current = element('output', '', '100%');
  const decrease = button('缩小', () => setZoom(zoom - 10));
  const increase = button('放大', () => setZoom(zoom + 10));
  const reset = button('重置', () => setZoom(100));
  function setZoom(percent) {
    zoom = Math.max(40, Math.min(percent, 200));
    graph.style.setProperty('--map-zoom', String(zoom / 100));
    current.value = `${zoom}%`;
    decrease.disabled = zoom === 40;
    increase.disabled = zoom === 200;
  }
  toolbar.append(label, decrease, current, increase, reset);
  status.hidden = true;
}

async function showViewer() {
  const parameters = new URLSearchParams(location.search);
  const type = parameters.get('type');
  const path = parameters.get('path');
  const root = parameters.get('root');
  const toolbar = document.querySelector('#format-toolbar');
  const status = document.querySelector('#format-status');
  const content = document.querySelector('#format-content');

  try {
    if (!path || !['json', 'jsonl', 'xmind'].includes(type)) throw new Error('文档预览参数不完整。');
    const query = new URLSearchParams({ path });
    if (root !== null) query.set('root', root);
    const url = `/api/format?${query}`;
    if (type === 'jsonl') {
      await showJsonLines(url, toolbar, content, status);
      return;
    }
    const response = await fetch(url);
    if (!response.ok) {
      const message = await response.json().catch(() => ({}));
      throw new Error(message.error ?? `读取文档失败（HTTP ${response.status}）。`);
    }
    const isMap = type === 'xmind';
    const bytes = await readBytes(response, isMap ? maxMapBytes : maxTextBytes,
      `文件超过 ${isMap ? 32 : 16} MiB 预览上限。`);
    if (isMap) showMap(await readXMindArchive(bytes), toolbar, content, status);
    else showJson(decodeText(bytes), toolbar, content, status);
    toolbar.hidden = !toolbar.childElementCount;
  } catch (error) {
    status.hidden = false;
    status.dataset.error = 'true';
    status.textContent = `无法预览此文件。${error.message}`;
  }
}

if (typeof document !== 'undefined') {
  document.addEventListener('keydown', (event) => {
    if (window.parent === window || event.shiftKey || event.isComposing) return;
    const key = event.key.toLowerCase();
    const action = (event.ctrlKey || event.metaKey) && !event.altKey && key === 'p' ? 'open-file-picker'
      : event.altKey && !event.ctrlKey && !event.metaKey && key === 'w' ? 'close-tab' : null;
    if (!action) return;
    event.preventDefault();
    window.parent.postMessage({ command: '__serverAppShortcut', args: [action] }, location.origin);
  });
  void showViewer();
}
