const $ = id => document.getElementById(id);
const query = new URLSearchParams(location.search);
const basename = (query.get('path') || '文档.pdf').split(/[\\/]/).pop();
const writeback = query.get('writeback') === '1' && query.get('root')?.startsWith('remote:') && !!crypto.subtle;
query.delete('writeback');
const maxBytes = 64 * 1024 * 1024;
const controller = new AbortController();
const { signal } = controller;
let pdfjs;
let current;
let previous;
let remoteRevision;
let remoteVersion;
let doc;
let number = 1;
let busy = true;
let pending = false;
let renderSerial = 0;
let renderTask;
let lastState;
let previewWidth;
let point;
let bodyPage;
let selectedText;
let regionChoice;
let regionBounds;
let regionOriginal = '';
let displayedPage;
let drag;
let recognition;

const editingBody = () => $('tool').value === 'body';
const hasBodyDraft = () => regionBounds ? $('body-text').value !== regionOriginal : selectedText && $('body-text').value !== selectedText.text;

function canDiscardBodyDraft() {
  return !hasBodyDraft() || confirm('这段文字尚未应用。放弃当前修改？');
}

function clearTextSelection() {
  stopRecognition();
  if (drag) {
    if ($('paper').hasPointerCapture(drag.pointerId)) $('paper').releasePointerCapture(drag.pointerId);
    drag = undefined;
  }
  selectedText = undefined;
  regionBounds = undefined;
  regionOriginal = '';
  $('paper').querySelector('.body-region')?.remove();
  $('body-text').value = '';
  $('body-label').hidden = true;
  $('body-limit').hidden = true;
  $('body-hint').hidden = false;
  $('body-hint').textContent = '正在查找可编辑文字…';
}

const dirty = () => pending || Boolean(current && (writeback ? current !== remoteVersion : !current.original && !current.downloaded));
function notify(type, fields = {}) {
  if (parent !== window) parent.postMessage({ type, ...fields }, location.origin);
}
function status(message, error = false) {
  $('status').textContent = message;
  $('status').dataset.error = String(error);
}
function refresh() {
  const disabled = busy || !current;
  $('controls').disabled = disabled;
  $('prev').disabled = disabled || number === 1;
  $('next').disabled = disabled || number >= current.info.pageCount;
  $('page').disabled = disabled;
  $('page').value = number;
  $('page').max = current?.info.pageCount ?? 1;
  $('total').textContent = current?.info.pageCount ?? '—';
  $('save').disabled = disabled || current.original || pending;
  $('save-back').disabled = disabled || !remoteRevision || current === remoteVersion || pending;
  $('revert').disabled = disabled || !previous;
  const remove = $('tool').value === 'removeWatermark';
  $('apply').disabled = disabled || (editingBody() && !hasBodyDraft() && !regionBounds) || (remove && !current?.info.watermarkPages.length);
  $('apply').textContent = editingBody() && (regionBounds || selectedText) && !$('body-text').value ? '删除所选文字并预览' : '应用并预览';
  if (remove && current) {
    const pages = current.info.watermarkPages;
    $('detected').textContent = pages.length ? '检测到可移除水印的页码：' + compactPages(pages) :
      '未检测到可移除的水印。已融入页面图像的水印无法单独移除。';
  }
  const state = { dirty: dirty(), busy };
  document.documentElement.dataset.pdfDirty = String(state.dirty);
  document.documentElement.dataset.pdfBusy = String(busy);
  const key = JSON.stringify(state);
  if (key !== lastState) notify('pdf-editor-state', state);
  lastState = key;
}
function compactPages(pages) {
  const parts = [];
  for (let i = 0; i < pages.length; i++) {
    const start = pages[i];
    while (i + 1 < pages.length && pages[i + 1] === pages[i] + 1) i++;
    parts.push(start === pages[i] ? String(start) : start + '–' + pages[i]);
  }
  return parts.join('、');
}
async function pdfBlob(response) {
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(detail?.error || `读取 PDF 失败（HTTP ${response.status}）`);
  }
  const reader = response.body.getReader();
  let size = 0;
  const chunks = [];
  try {
    if (Number(response.headers.get('Content-Length')) > maxBytes) throw new Error('PDF 编辑支持 64 MiB 以内的文件。');
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('PDF 编辑支持 64 MiB 以内的文件。');
      chunks.push(value);
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw e;
  }
  return new Blob(chunks, { type: 'application/pdf' });
}
function editRequest(command, blob, op) {
  const headers = { 'Content-Type': 'application/pdf' };
  if (op) headers['X-Pdf-Operation'] = encodeURIComponent(JSON.stringify(op));
  return fetch('/api/pdf/edit?command=' + command, { method: 'POST', headers, body: blob, signal, cache: 'no-store' });
}
async function inspect(blob) {
  const response = await editRequest('inspect', blob);
  const info = await response.json();
  if (!response.ok) throw new Error(info.error || `PDF 检查失败（HTTP ${response.status}）`);
  if (!Number.isInteger(info.pageCount) || info.pageCount < 1 || !Array.isArray(info.watermarkPages)) {
    throw new Error('无法读取 PDF 的页数和水印信息。');
  }
  return { blob, info };
}
function makeOperation() {
  const type = $('tool').value;
  let pages = $('scope').value;
  let selected;
  if (pages === 'current') pages = String(number);
  if (pages === 'custom') pages = $('range').value.trim().replaceAll('，', ',').replace(/\s*([,-])\s*/g, '$1');
  if (pages !== 'all') {
    const spans = pages.split(',');
    if (!spans.every(s => /^\d+(?:-\d+)?$/.test(s))) throw new Error('请填写有效的页码范围，例如 1,3-5。');
    selected = new Set();
    for (const span of spans) {
      const [a, b = a] = span.split('-').map(Number);
      if (a < 1 || b < a || b > current.info.pageCount) throw new Error(`页码须在 1 到 ${current.info.pageCount} 之间，范围须从小到大。`);
      for (let n = a; n <= b; n++) selected.add(n);
    }
  }
  if (type === 'delete' && (!selected || selected.size === current.info.pageCount)) throw new Error('至少需要保留一页。');
  const op = { type, pages };
  if (type === 'rotate') op.angle = Number($('rotation').value);
  if (type === 'watermark' || type === 'text') {
    op.text = $('text').value.trim();
    if (!op.text || [...op.text].length > 200) throw new Error('请输入 1 到 200 个字符的单行文字。');
    if (type === 'text' && $('position').value === 'point') {
      if (!point) throw new Error('请先在当前页面上点击文字中心位置。');
      Object.assign(op, point);
      op.position = 'center';
    } else op.position = $('position').value;
    op.fontSize = Number($('size').value);
  }
  if (type === 'watermark') {
    op.angle = Number($('angle').value);
    op.opacity = Number($('opacity').value) / 100;
  }
  let targetPage = selected && !selected.has(number) ? Math.min(...selected) : number;
  if (type === 'removeWatermark') {
    const affected = current.info.watermarkPages.filter(page => !selected || selected.has(page));
    if (!affected.length) throw new Error('所选页面没有检测到可移除的水印。');
    if (!affected.includes(targetPage)) targetPage = affected[0];
  }
  return { op, targetPage };
}
function updateFields() {
  const type = $('tool').value;
  const text = type === 'text' || type === 'watermark';
  $('body-fields').hidden = !editingBody();
  $('scope-field').hidden = editingBody();
  $('paper').classList.toggle('pick-region', editingBody() && $('region-mode').checked);
  $('point-option').hidden = type !== 'text';
  if (type !== 'text' && $('position').value === 'point') $('position').value = 'center';
  showPoint();
  $('text-fields').hidden = !text;
  $('watermark-fields').hidden = type !== 'watermark';
  $('rotate-field').hidden = type !== 'rotate';
  $('detected').hidden = type !== 'removeWatermark';
  $('range-field').hidden = editingBody() || $('scope').value !== 'custom';
  $('text-label').textContent = type === 'text' ? '添加的文字' : '水印文字';
  $('text').placeholder = type === 'text' ? '输入要添加的文字' : '例如：内部资料';
  for (const id of ['size', 'text', 'position']) $(id).disabled = !text;
  for (const id of ['angle', 'opacity']) $(id).disabled = type !== 'watermark';
  refresh();
}
function showPoint() {
  const placing = $('tool').value === 'text';
  const selected = placing && $('position').value === 'point' && point;
  const paper = $('paper');
  paper.classList.toggle('pick-position', placing);
  paper.classList.toggle('has-point', Boolean(selected));
  $('point-hint').hidden = !placing;
  $('point-hint').textContent = selected ? '文字中心位于距左 ' + Math.round(point.x * 100) + '%、距顶 ' + Math.round(point.y * 100) + '%。' :
    '可在预览页上点击文字中心，也可从位置列表选择。';
  if (selected) {
    paper.style.setProperty('--point-x', point.x * 100 + '%');
    paper.style.setProperty('--point-y', point.y * 100 + '%');
  }
}
$('paper').onclick = e => {
  if (busy || $('tool').value !== 'text' || e.target.tagName !== 'CANVAS' || Number(e.target.dataset.page) !== number) return;
  const rect = e.target.getBoundingClientRect();
  point = { x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)), y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)) };
  $('position').value = 'point';
  pending = true;
  showPoint();
  refresh();
};
$('position').onchange = () => {
  if ($('position').value !== 'point') point = undefined;
  showPoint();
};
function clearRender() {
  renderSerial++;
  renderTask?.cancel();
  renderTask = undefined;
}

function selectText(object, button) {
  if (busy || !editingBody()) return;
  if (selectedText?.id !== object.id) {
    if (!canDiscardBodyDraft()) return;
    $('paper').querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
    button.setAttribute('aria-pressed', 'true');
    selectedText = object;
    $('body-text').value = object.text;
    $('body-label').hidden = false;
    $('body-limit').hidden = false;
    $('body-limit').textContent = '每次编辑一个单行文字对象，最多 2000 个字符。清空后应用可删除该段文字。';
    $('body-hint').hidden = true;
    pending = false;
    refresh();
  }
  $('body-text').focus();
  $('body-text').select();
}

function applySelectionMode() {
  const layer = $('paper').querySelector('.body-layer');
  const region = regionChoice ?? (layer ? !layer.childElementCount : false);
  $('region-mode').checked = region;
  $('paper').classList.toggle('pick-region', editingBody() && region);
  if (layer) layer.hidden = region;
  if (region) {
    $('body-hint').textContent = (layer && !layer.childElementCount ? '本页没有可点选的文字对象。' : '') +
      '在页面上拖框，完整选中一行字形并避开图片、边框和底纹。扫描图像中的文字无法单独替换。';
  } else {
    $('body-hint').textContent = layer?.childElementCount ? '点击页面上的文字以编辑。' :
      '没有可点选的文字对象，可切换为框选编辑。';
  }
}
$('region-mode').onchange = () => {
  const requested = $('region-mode').checked;
  if (!canDiscardBodyDraft()) { $('region-mode').checked = !requested; return; }
  clearTextSelection();
  $('paper').querySelector('[aria-pressed="true"]')?.setAttribute('aria-pressed', 'false');
  regionChoice = requested;
  applySelectionMode();
  pending = false;
  refresh();
};

function paintRegion(a, b) {
  let mark = $('paper').querySelector('.body-region');
  if (!mark) {
    mark = document.createElement('div');
    mark.className = 'body-region';
    $('paper').append(mark);
  }
  mark.style.left = Math.min(a[0], b[0]) * 100 + '%';
  mark.style.top = Math.min(a[1], b[1]) * 100 + '%';
  mark.style.width = Math.abs(a[0] - b[0]) * 100 + '%';
  mark.style.height = Math.abs(a[1] - b[1]) * 100 + '%';
}
function paintSavedRegion() {
  if (!regionBounds || !displayedPage) { $('paper').querySelector('.body-region')?.remove(); return; }
  const { view } = displayedPage;
  const [x1, y1, x2, y2] = view.convertToViewportRectangle(regionBounds);
  paintRegion([x1 / view.width, y1 / view.height], [x2 / view.width, y2 / view.height]);
}
function stopRecognition(message) {
  if (recognition) {
    clearTimeout(recognition.timer);
    recognition.controller.abort();
    recognition = undefined;
  }
  $('ocr-progress').hidden = !message;
  $('cancel-ocr').hidden = true;
  $('ocr-status').textContent = message || '';
}
$('cancel-ocr').onclick = () => { stopRecognition('识别已取消，可直接输入替换文字。'); $('body-text').focus(); };
function recognizeRegion(page, bounds) {
  stopRecognition();
  const controller = new AbortController();
  const { signal } = controller;
  $('ocr-progress').hidden = false;
  $('ocr-status').textContent = '正在本机识别选区，可直接输入替换文字。';
  $('cancel-ocr').hidden = false;
  const timer = setTimeout(async () => {
    try {
      const { recognizeTextRegion } = await import('./pdf-body-ocr.mjs');
      if (signal.aborted) return;
      const result = await recognizeTextRegion(page, bounds, { signal });
      if (signal.aborted) return;
      const text = result.replace(/[\r\n]+/g, ' ').trim();
      if (text && [...text].length <= 2000) {
        regionOriginal = text;
        $('body-text').value = text;
        stopRecognition('已识别原字，请核对后修改。');
        refresh();
      } else {
        stopRecognition('未识别出合适的单行文字，可直接输入。');
      }
    } catch {
      if (!signal.aborted) stopRecognition('本机识别未完成，可直接输入替换文字。');
    }
  }, 250);
  recognition = { controller, timer };
}
function paperPoint(event) {
  const rect = $('paper').getBoundingClientRect();
  return [Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)),
    Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))];
}
$('paper').onpointerdown = event => {
  if (busy || drag || event.button !== 0 || !editingBody() || !$('region-mode').checked ||
      number !== displayedPage?.number || current.blob !== displayedPage.blob) return;
  event.preventDefault();
  drag = { start: paperPoint(event), pointerId: event.pointerId };
  $('paper').setPointerCapture(event.pointerId);
};
$('paper').onpointermove = event => {
  if (drag?.pointerId === event.pointerId) paintRegion(drag.start, paperPoint(event));
};
$('paper').onpointerup = event => {
  if (drag?.pointerId !== event.pointerId) return;
  const { start } = drag;
  const end = paperPoint(event);
  drag = undefined;
  $('paper').releasePointerCapture(event.pointerId);
  const { view } = displayedPage;
  if (Math.abs(end[0] - start[0]) * view.width < 4 || Math.abs(end[1] - start[1]) * view.height < 4 || !canDiscardBodyDraft()) {
    paintSavedRegion();
    return;
  }
  const [x1, y1] = view.convertToPdfPoint(start[0] * view.width, start[1] * view.height);
  const [x2, y2] = view.convertToPdfPoint(end[0] * view.width, end[1] * view.height);
  regionBounds = [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)];
  regionOriginal = '';
  $('body-label').hidden = false;
  $('body-hint').hidden = true;
  $('body-limit').hidden = false;
  $('body-limit').textContent = '输入单行替换文字，最多 2000 个字符。留空后应用将删除框内完整字形。';
  $('body-text').value = '';
  $('body-text').focus();
  pending = false;
  paintSavedRegion();
  recognizeRegion(displayedPage.page, regionBounds);
  refresh();
};
$('paper').onlostpointercapture = event => {
  if (drag?.pointerId === event.pointerId) { drag = undefined; paintSavedRegion(); }
};

async function buildTextLayer(view, serial) {
  const isCurrent = () => serial === renderSerial && editingBody() && !signal.aborted;
  if (!bodyPage || bodyPage.blob !== current.blob || bodyPage.number !== number) {
    const blob = current.blob;
    const pageNumber = number;
    const objects = import('./pdf-body.mjs').then(api => api.listTextObjects(blob, pageNumber));
    bodyPage = { blob, number, objects };
  }
  try {
    const objects = await bodyPage.objects;
    if (!isCurrent()) return;
    const layer = document.createElement('div');
    layer.className = 'body-layer';
    for (const object of objects) {
      const [x1, y1, x2, y2] = view.convertToViewportRectangle(object.bounds);
      const left = Math.max(0, Math.min(x1, x2));
      const top = Math.max(0, Math.min(y1, y2));
      const width = Math.min(view.width, Math.max(x1, x2)) - left;
      const height = Math.min(view.height, Math.max(y1, y2)) - top;
      if (!(width > 0 && height > 0)) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'body-hit';
      button.setAttribute('aria-label', '编辑文字：' + object.text.slice(0, 100));
      button.setAttribute('aria-pressed', String(object.id === selectedText?.id));
      button.style.left = left / view.width * 100 + '%';
      button.style.top = top / view.height * 100 + '%';
      button.style.width = width / view.width * 100 + '%';
      button.style.height = height / view.height * 100 + '%';
      button.onclick = () => selectText(object, button);
      layer.append(button);
    }
    $('paper').append(layer);
    applySelectionMode();
  } catch (e) {
    if (isCurrent()) {
      bodyPage = undefined;
      $('body-hint').textContent = '无法读取本页文字。' + e.message;
    }
  }
}

async function drawPage() {
  clearRender();
  const serial = renderSerial;
  if (!doc || signal.aborted) return;
  const panel = $('viewport');
  const css = getComputedStyle(panel);
  const width = panel.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
  if (width < 1) return;
  try {
    const page = await doc.getPage(number);
    if (serial !== renderSerial) return;
    const base = page.getViewport({ scale: 1 });
    const fit = Math.min(width / base.width, 12000 / base.height);
    const view = page.getViewport({ scale: fit });
    const ratio = Math.min(window.devicePixelRatio || 1, 2, 8192 / Math.max(view.width, view.height), Math.sqrt(8000000 / (view.width * view.height)));
    const canvas = document.createElement('canvas');
    canvas.setAttribute('aria-label', '第 ' + number + ' 页');
    canvas.dataset.page = number;
    canvas.width = Math.max(1, Math.round(view.width * ratio));
    canvas.height = Math.max(1, Math.round(view.height * ratio));
    canvas.style.width = view.width + 'px';
    canvas.style.height = view.height + 'px';
    renderTask = page.render({ canvas, viewport: view, transform: [ratio, 0, 0, ratio, 0, 0] });
    await renderTask.promise;
    if (serial === renderSerial) {
      $('paper').replaceChildren(canvas);
      displayedPage = { view, page, rotation: page.rotate, number, blob: current.blob };
      paintSavedRegion();
      if (editingBody()) void buildTextLayer(view, serial);
    }
  } catch (e) {
    if (serial === renderSerial && !signal.aborted) {
      $('paper').replaceChildren();
      status('当前页预览失败。' + e.message, true);
    }
  }
}
async function show(version, pageNumber) {
  const task = pdfjs.getDocument({
    data: await version.blob.arrayBuffer(), isEvalSupported: false, enableXfa: false,
    canvasMaxAreaInBytes: 32 * 1024 * 1024,
    cMapUrl: '/vendor/pdfjs/cmaps/', cMapPacked: true, standardFontDataUrl: '/vendor/pdfjs/standard_fonts/',
    wasmUrl: '/vendor/pdfjs/wasm/', iccUrl: '/vendor/pdfjs/iccs/',
  });
  let opened;
  try {
    opened = await task.promise;
    if (opened.numPages !== version.info.pageCount) throw new Error('PDF 页数与编辑结果不一致。');
  } catch (e) {
    await task.destroy();
    throw e;
  }
  const oldDoc = doc;
  clearRender();
  current = version;
  doc = opened;
  bodyPage = undefined;
  regionChoice = undefined;
  displayedPage = undefined;
  $('paper').querySelector('.body-layer')?.remove();
  clearTextSelection();
  point = undefined;
  if ($('position').value === 'point') $('position').value = 'center';
  showPoint();
  number = Math.max(1, Math.min(pageNumber, doc.numPages));
  $('viewport').scrollTop = 0;
  await oldDoc?.destroy();
  await drawPage();
}
async function work(message, action) {
  if (busy) return;
  busy = true;
  status(message);
  refresh();
  try { await action(); } catch (e) { if (!signal.aborted) status(e.message, true); }
  finally { busy = false; refresh(); }
}
function go(n) {
  if (busy || !current || !Number.isInteger(n)) return;
  const next = Math.min(Math.max(n, 1), current.info.pageCount);
  if (next === number) { refresh(); return; }
  if (!canDiscardBodyDraft()) { refresh(); return; }
  if (editingBody()) pending = false;
  regionChoice = undefined;
  displayedPage = undefined;
  clearTextSelection();
  $('paper').querySelector('.body-layer')?.remove();
  point = undefined;
  showPoint();
  number = next;
  $('viewport').scrollTop = 0;
  refresh();
  void drawPage();
}
$('prev').onclick = () => go(number - 1);
$('next').onclick = () => go(number + 1);
$('page').onchange = () => go(Number($('page').value));
$('tool').onchange = () => {
  if (!canDiscardBodyDraft()) { $('tool').value = 'body'; refresh(); return; }
  clearTextSelection();
  regionChoice = undefined;
  $('paper').querySelector('.body-layer')?.remove();
  point = undefined;
  if ($('scope').value !== 'custom') {
    $('scope').value = ['text', 'rotate', 'delete'].includes($('tool').value) ? 'current' : 'all';
  }
  if ($('tool').value === 'text') $('size').value = '16';
  if ($('tool').value === 'watermark') $('size').value = '36';
  pending = false;
  if ($('status').dataset.error === 'true') status('');
  updateFields();
  if (editingBody()) void drawPage();
};
$('scope').onchange = updateFields;
$('edit-form').oninput = e => {
  if (e.target.id === 'body-text' && recognition) stopRecognition();
  if (e.target.id !== 'tool') pending = editingBody() ? Boolean(hasBodyDraft()) : true;
  refresh();
};
$('edit-form').onsubmit = event => {
  event.preventDefault();
  let operation;
  let replacement;
  if (editingBody()) {
    if (!regionBounds && !hasBodyDraft()) return;
    const text = $('body-text').value;
    if (/[\r\n\u0000]/.test(text) || [...text].length > 2000) { status('请输入不超过 2000 个字符的单行文字。', true); return; }
    replacement = regionBounds ? { pageNumber: number, bounds: regionBounds, rotation: displayedPage.rotation, text }
      : { pageNumber: number, id: selectedText.id, expected: selectedText.text, text };
    stopRecognition();
  } else {
    try { operation = makeOperation(); } catch (e) { status(e.message, true); return; }
  }
  pending = true;
  void work('正在处理 PDF…', async () => {
    const before = { version: current, number };
    let bytes;
    if (replacement) {
      const api = await import('./pdf-body.mjs');
      bytes = replacement.bounds ? await api.replaceTextRegion(current.blob, replacement) : await api.replaceTextObject(current.blob, replacement);
      if (bytes.size > maxBytes) throw new Error('编辑结果超过 64 MiB。');
    } else {
      bytes = await pdfBlob(await editRequest('apply', current.blob, operation.op));
    }
    const updated = await inspect(bytes);
    status(writeback ? '已应用，可保存到远端或另存副本。' : '已应用，可继续编辑或另存副本。');
    await show(updated, operation?.targetPage ?? number);
    previous = before;
    pending = false;
  });
};
$('revert').onclick = () => canDiscardBodyDraft() && void work('正在撤销…', async () => {
  if (!previous) return;
  status('已撤销上一步。');
  await show(previous.version, previous.number);
  previous = undefined;
  pending = false;
});
function saveDialog() {
  if (busy || !current || current.original) return;
  if (pending) { status('请先应用当前设置，再下载副本。'); return; }
  if (!$('save-dialog').open) $('save-dialog').showModal();
  $('filename').focus();
  $('filename').select();
}
function saveBack() {
  if (!writeback || busy || !current || !remoteRevision || current === remoteVersion) return;
  if (pending) { status('请先应用当前设置，再保存到远端。'); return; }
  void work('正在保存到远端…', async () => {
    const target = new URLSearchParams({
      root: query.get('root'), path: query.get('path'), revision: remoteRevision,
    });
    const result = await fetch('/api/remote-file?' + target, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' },
      body: current.blob, signal, cache: 'no-store',
    });
    const saved = await result.json().catch(() => null);
    if (!result.ok) throw new Error(saved?.error || `保存到远端失败（HTTP ${result.status}）`);
    if (typeof saved?.revision !== 'string' || !/^[0-9a-f]{64}$/.test(saved.revision) || saved.size !== current.blob.size) {
      throw new Error('远端节点返回的保存结果无效。');
    }
    remoteRevision = saved.revision;
    remoteVersion = current;
    status('已保存到远端。');
    notify('pdf-editor-saved');
  });
}
$('filename').value = basename.replace(/\.pdf$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') + '-编辑.pdf';
$('filename').oninput = () => $('filename').setCustomValidity('');
$('save').onclick = saveDialog;
$('save-back').onclick = saveBack;
if (writeback) {
  $('save-back').hidden = false;
  $('save').classList.remove('primary');
  $('save').title = '下载修改后的 PDF 副本';
}
$('cancel').onclick = () => $('save-dialog').close();
$('save-form').onsubmit = event => {
  event.preventDefault();
  let name = $('filename').value.trim();
  if (!name || /[<>:"/\\|?*\x00-\x1f]/.test(name) || /[. ]$/.test(name)) {
    $('filename').setCustomValidity('请输入有效的文件名。'); $('filename').reportValidity(); return;
  }
  if (!/\.pdf$/i.test(name)) name += '.pdf';
  const url = URL.createObjectURL(current.blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60000);
  current.downloaded = true;
  $('save-dialog').close();
  status('已请求下载 ' + name + '。');
  refresh();
};
function requestClose() {
  if (dirty() && !confirm('PDF 有未保存的修改。放弃修改并返回阅读？')) return;
  if (parent !== window) notify('pdf-editor-close');
  else location.replace('/view/pdf?' + query + location.hash);
}
$('close').onclick = requestClose;
window.addEventListener('message', event => {
  if (event.origin === location.origin && event.source === parent && event.data?.type === 'pdf-editor-request-close') requestClose();
});
window.addEventListener('keydown', event => {
  if (event.repeat || event.isComposing) return;
  if (event.key === 'F2' && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey) {
    event.preventDefault(); if (!$('save-dialog').open) requestClose();
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    if (writeback && !$('save-dialog').open) saveBack();
    else saveDialog();
  }
});
const resize = new ResizeObserver(() => {
  const width = $('viewport').clientWidth;
  if (width !== previewWidth) { previewWidth = width; void drawPage(); }
});
resize.observe($('viewport'));
window.addEventListener('pagehide', () => { resize.disconnect(); clearRender(); stopRecognition(); controller.abort(); void doc?.destroy(); }, { once: true });

async function start() {
  busy = false;
  await work('正在读取 PDF…', async () => {
    pdfjs = await import('/vendor/pdf.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.mjs';
    const bytes = await pdfBlob(await fetch('/view/pdf?' + query, { signal, cache: 'no-store' }));
    const version = await inspect(bytes);
    version.original = true;
    if (writeback) {
      const digest = await crypto.subtle.digest('SHA-256', await bytes.arrayBuffer());
      remoteRevision = Array.from(new Uint8Array(digest), n => n.toString(16).padStart(2, '0')).join('');
      remoteVersion = version;
    }
    status('');
    const hashPage = Number(new URLSearchParams(location.hash.slice(1)).get('page'));
    const target = Number.isSafeInteger(hashPage) && hashPage > 0 ? hashPage : 1;
    await show(version, target);
  });
}
updateFields();
void start();
