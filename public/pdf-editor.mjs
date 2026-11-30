const $ = id => document.getElementById(id);
const query = new URLSearchParams(location.search);
const basename = (query.get('path') || '文档.pdf').split(/[\\/]/).pop();
const maxBytes = 64 * 1024 * 1024;
const controller = new AbortController();
const { signal } = controller;
let pdfjs;
let current;
let previous;
let doc;
let number = 1;
let busy = true;
let pending = false;
let renderSerial = 0;
let renderTask;
let lastState;
let previewWidth;
let point;

const dirty = () => pending || Boolean(current && !current.original && !current.downloaded);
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
  $('revert').disabled = disabled || !previous;
  const remove = $('tool').value === 'removeWatermark';
  $('apply').disabled = disabled || (remove && !current?.info.watermarkPages.length);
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
  $('point-option').hidden = type !== 'text';
  if (type !== 'text' && $('position').value === 'point') $('position').value = 'center';
  showPoint();
  $('text-fields').hidden = !text;
  $('watermark-fields').hidden = type !== 'watermark';
  $('rotate-field').hidden = type !== 'rotate';
  $('detected').hidden = type !== 'removeWatermark';
  $('range-field').hidden = $('scope').value !== 'custom';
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
    if (serial === renderSerial) $('paper').replaceChildren(canvas);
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
  if (next !== number) { point = undefined; showPoint(); }
  number = next;
  $('viewport').scrollTop = 0;
  refresh();
  void drawPage();
}
$('prev').onclick = () => go(number - 1);
$('next').onclick = () => go(number + 1);
$('page').onchange = () => go(Number($('page').value));
$('tool').onchange = () => {
  point = undefined;
  if ($('scope').value !== 'custom') {
    $('scope').value = ['text', 'rotate', 'delete'].includes($('tool').value) ? 'current' : 'all';
  }
  if ($('tool').value === 'text') $('size').value = '16';
  if ($('tool').value === 'watermark') $('size').value = '36';
  pending = false;
  if ($('status').dataset.error === 'true') status('');
  updateFields();
};
$('scope').onchange = updateFields;
$('edit-form').oninput = e => {
  if (e.target.id !== 'tool') pending = true;
  refresh();
};
$('edit-form').onsubmit = event => {
  event.preventDefault();
  let operation;
  try { operation = makeOperation(); } catch (e) { status(e.message, true); return; }
  pending = true;
  void work('正在处理 PDF…', async () => {
    const { op, targetPage } = operation;
    const before = { version: current, number };
    const bytes = await pdfBlob(await editRequest('apply', current.blob, op));
    const updated = await inspect(bytes);
    status('已应用，可继续编辑或另存副本。');
    await show(updated, targetPage);
    previous = before;
    pending = false;
  });
};
$('revert').onclick = () => void work('正在撤销…', async () => {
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
$('filename').value = basename.replace(/\.pdf$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_') + '-编辑.pdf';
$('filename').oninput = () => $('filename').setCustomValidity('');
$('save').onclick = saveDialog;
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
  if (dirty() && !confirm('有尚未导出的 PDF 修改。放弃修改并返回阅读？')) return;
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
    event.preventDefault(); saveDialog();
  }
});
const resize = new ResizeObserver(() => {
  const width = $('viewport').clientWidth;
  if (width !== previewWidth) { previewWidth = width; void drawPage(); }
});
resize.observe($('viewport'));
window.addEventListener('pagehide', () => { resize.disconnect(); clearRender(); controller.abort(); void doc?.destroy(); }, { once: true });

async function start() {
  busy = false;
  await work('正在读取 PDF…', async () => {
    pdfjs = await import('/vendor/pdf.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdf.worker.mjs';
    const bytes = await pdfBlob(await fetch('/view/pdf?' + query, { signal, cache: 'no-store' }));
    const version = await inspect(bytes);
    version.original = true;
    status('');
    const hashPage = Number(new URLSearchParams(location.hash.slice(1)).get('page'));
    const target = Number.isSafeInteger(hashPage) && hashPage > 0 ? hashPage : 1;
    await show(version, target);
  });
}
void start();
