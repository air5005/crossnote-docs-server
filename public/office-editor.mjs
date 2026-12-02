const $ = (id) => document.getElementById('office-' + id);
const parser = new DOMParser();
const serializer = new XMLSerializer();
const xmlNS = 'http://www.w3.org/XML/1998/namespace';
const wordNamespaces = new Set([
  'http://schemas.openxmlformats.org/wordprocessingml/2006/main', 'http://purl.oclc.org/ooxml/wordprocessingml/main',
]);
const sheetNamespaces = new Set([
  'http://schemas.openxmlformats.org/spreadsheetml/2006/main', 'http://purl.oclc.org/ooxml/spreadsheetml/main',
]);
const maxWorkbookRow = 1_048_576;
const maxWorkbookColumn = 16_384;
const rowsPerPage = 24;
const columnsPerPage = 10;
const wordEdits = new Map();
const excelEdits = new Map();
let model;
let bytes;
let revision;
let activeSheet;
let selection = { row: 1, col: 1 };
let fileURL;
let type;
let saving = false;
let loadingSheet = false;
let dirty = false;

function childElements(element, localName) {
  if (!element) return [];
  return Array.from(element.children).filter(child =>
    child.namespaceURI === element.namespaceURI && (!localName || child.localName === localName));
}

const first = (element, name) => childElements(element, name)[0];

function newElement(parent, name, value) {
  const qualifiedName = parent.prefix ? parent.prefix + ':' + name : name;
  const element = parent.ownerDocument.createElementNS(parent.namespaceURI, qualifiedName);
  if (value !== undefined) element.textContent = value;
  return element;
}

async function openZip(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  const entries = Object.values(zip.files);
  if (entries.length > 50_000 ||
      entries.reduce((size, entry) => size + (entry._data?.uncompressedSize ?? 0), 0) > 256 * 1024 * 1024) {
    throw new Error('Office 文件解压后过大，无法在此编辑。');
  }
  return zip;
}

async function readXML(zip, path) {
  const entry = zip.file(path);
  if (!entry) throw new Error('Office 文件缺少必要的部件。');
  if (entry._data.uncompressedSize > 32 * 1024 * 1024) throw new Error('Office 文档部件过大。');
  const source = await entry.async('string');
  const xml = parser.parseFromString(source, 'application/xml');
  if (xml.doctype || xml.querySelector('parsererror')) throw new Error('Office 文件包含无法读取的 XML。');
  return xml;
}

async function relationships(zip, part = '') {
  const split = part.lastIndexOf('/') + 1;
  const directory = part.slice(0, split);
  const name = part.slice(split);
  const filename = directory + '_rels/' + name + '.rels';
  const document = await readXML(zip, filename);
  const result = new Map();
  for (const rel of childElements(document.documentElement, 'Relationship')) {
    if (rel.getAttribute('TargetMode') === 'External') continue;
    const target = rel.getAttribute('Target');
    if (!target) continue;
    const resolved = new URL(target, 'https://package.invalid/' + directory);
    if (resolved.origin !== 'https://package.invalid' || resolved.search || resolved.hash) continue;
    const parts = resolved.pathname.slice(1).split('/').map(decodeURIComponent);
    if (parts.some(part => !part || part.includes('/') || part.includes('\\') || part === '.' || part === '..')) continue;
    result.set(rel.getAttribute('Id'), { kind: rel.getAttribute('Type')?.split('/').at(-1), path: parts.join('/') });
  }
  return result;
}

function paragraphs(xml) {
  const root = xml.documentElement;
  const body = first(root, 'body');
  if (!body || root.localName !== 'document' || !wordNamespaces.has(root.namespaceURI)) {
    throw new Error('无法读取 Word 正文。');
  }
  const items = [...body.getElementsByTagNameNS(root.namespaceURI, 'p')];
  if (items.length > 10_000) throw new Error('Word 正文段落过多，无法在此编辑。');
  return items.map(paragraph => {
    const children = [...paragraph.children];
    const runs = childElements(paragraph, 'r');
    const texts = runs.flatMap(run => childElements(run, 't'));
    const tabular = !!paragraph.parentElement.closest('tc');
    const writableContainer = !paragraph.parentElement.closest('ins, del, moveFrom, moveTo, sdt, txbxContent');
    const text = [...paragraph.getElementsByTagNameNS(root.namespaceURI, 't')].map(elem => elem.textContent).join('');
    const editable = writableContainer &&
      children.every(node => node.namespaceURI === root.namespaceURI && ['pPr', 'r'].includes(node.localName)) &&
      runs.every(run => [...run.children].every(node =>
        node.namespaceURI === root.namespaceURI && ['t', 'rPr'].includes(node.localName))) &&
      text.length <= 32_767 && !/[\r\n\t]/.test(text);
    return { paragraph, editable, tabular, texts, text };
  });
}

function wordText(target, value) {
  if (!target.editable || /[\r\n\t]/.test(value)) throw new Error('此 Word 段落只支持单行文本修改。');
  checkText(value);
  const { paragraph, texts, text: original } = target;
  if (!texts.length) {
    const run = newElement(paragraph, 'r');
    const text = newElement(run, 't');
    text.setAttributeNS(xmlNS, 'xml:space', 'preserve');
    text.textContent = value;
    run.append(text);
    paragraph.append(run);
    return;
  }
  // Keep unchanged pieces in their original runs so their formatting stays attached.
  let prefix = 0;
  while (prefix < original.length && prefix < value.length && original[prefix] === value[prefix]) prefix++;
  let suffix = 0;
  while (prefix + suffix < Math.min(original.length, value.length) &&
      original.at(-1 - suffix) === value.at(-1 - suffix)) suffix++;
  const oldEnd = original.length - suffix;
  const inserted = value.slice(prefix, value.length - suffix);
  let offset = 0;
  let placed = false;
  for (const text of texts) {
    const current = text.textContent;
    const end = offset + current.length;
    let output = current.slice(0, Math.max(0, prefix - offset));
    if (!placed && prefix <= end) {
      output += inserted;
      placed = true;
    }
    output += current.slice(Math.max(0, oldEnd - offset));
    if (output !== current) {
      checkText(output);
      text.textContent = output;
      text.setAttributeNS(xmlNS, 'xml:space', 'preserve');
    }
    offset = end;
  }
}

function parseAddress(value) {
  const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/.exec(value.trim().toUpperCase());
  if (!match) return;
  const row = Number(match[2]);
  const col = [...match[1]].reduce((acc, letter) => acc * 26 + letter.charCodeAt(0) - 64, 0);
  if (row <= maxWorkbookRow && col <= maxWorkbookColumn) return { row, col };
}

function columnName(column) {
  let name = '';
  while (column > 0) {
    column--;
    name = String.fromCharCode(65 + column % 26) + name;
    column = Math.floor(column / 26);
  }
  return name;
}

const address = ({ row, col }) => columnName(col) + row;
const stringText = element => first(element, 't')?.textContent ??
  childElements(element, 'r').map(run => first(run, 't')?.textContent ?? '').join('');

function parseRange(value) {
  const refs = (value ?? '').split(':').map(parseAddress);
  return refs.length === 2 && refs.every(Boolean) ? refs : undefined;
}

function contains([start, end], { row, col }) {
  return row >= start.row && row <= end.row && col >= start.col && col <= end.col;
}

function parseSheet(xml) {
  const root = xml.documentElement;
  const table = first(root, 'sheetData');
  if (!table || root.localName !== 'worksheet' || !sheetNamespaces.has(root.namespaceURI)) {
    throw new Error('无法读取此工作表。');
  }
  const rows = new Map();
  const formulaRanges = [];
  let rowIndex = 0;
  for (const row of childElements(table, 'row')) {
    const next = row.hasAttribute('r') ? Number(row.getAttribute('r')) : rowIndex + 1;
    if (!Number.isInteger(next) || next <= rowIndex || next > maxWorkbookRow) throw new Error('工作表行号无效。');
    rowIndex = next;
    const cells = new Map();
    let column = 0;
    for (const cell of childElements(row, 'c')) {
      const next = cell.hasAttribute('r') ? parseAddress(cell.getAttribute('r')) : { row: rowIndex, col: column + 1 };
      if (!next || next.row !== rowIndex || next.col <= column || next.col > maxWorkbookColumn) {
        throw new Error('工作表单元格位置无效。');
      }
      column = next.col;
      cells.set(column, cell);
      const formulaRange = parseRange(first(cell, 'f')?.getAttribute('ref'));
      if (formulaRange) formulaRanges.push(formulaRange);
    }
    rows.set(rowIndex, { node: row, cells });
  }
  const merged = childElements(first(root, 'mergeCells'), 'mergeCell')
    .map(node => parseRange(node.getAttribute('ref'))).filter(Boolean);
  return { xml, table, rows, merged, formulaRanges };
}

function readCell(sheet, position, strings) {
  const { row, col } = position;
  const cell = sheet.rows.get(row)?.cells.get(col);
  for (const range of sheet.merged) {
    const [start] = range;
    if ((row !== start.row || col !== start.col) && contains(range, position)) {
      return { kind: 'empty', value: '', locked: '合并区域，请编辑左上角单元格。' };
    }
  }
  const formula = first(cell, 'f');
  if (formula) return { kind: 'text', value: '=' + formula.textContent, locked: '此单元格含公式。' };
  const value = first(cell, 'v')?.textContent;
  if (sheet.formulaRanges.some(range => contains(range, position))) {
    return { kind: 'text', value: value ?? '', locked: '此单元格属于公式区域。' };
  }
  const kind = cell?.getAttribute('t');
  if (kind === 'inlineStr') return { kind: 'text', value: stringText(first(cell, 'is')) };
  if (value === undefined) return { kind: 'empty', value: '' };
  if (kind === 's') return { kind: 'text', value: strings[Number(value)] ?? '' };
  if (kind === 'str') return { kind: 'text', value };
  if (kind === 'b') return { kind: 'boolean', value: value === '1' ? 'TRUE' : 'FALSE' };
  if (!kind || kind === 'n') return { kind: 'number', value };
  return { kind: 'text', value, locked: '此单元格使用特殊的数据类型。' };
}

function following(mapping, index) {
  let bestKey = Infinity;
  for (const key of mapping.keys()) {
    if (key > index && key < bestKey) bestKey = key;
  }
  return mapping.get(bestKey);
}

function checkText(value) {
  if (value.length > 32_767 || /[\x00-\x08\x0b\x0c\x0e-\x1f\uD800-\uDFFF\uFFFE\uFFFF]/u.test(value)) {
    throw new Error('输入文本包含无法保存的字符，或超过 32767 个字符。');
  }
}

function writeCell(sheet, position, draft, strings) {
  if (readCell(sheet, position, strings).locked) throw new Error('所选单元格只能阅读。');
  const { row, col } = position;
  let record = sheet.rows.get(row);
  let cell = record?.cells.get(col);
  const isEmpty = draft.kind === 'empty';
  if (!cell && isEmpty) return;
  checkText(draft.value);
  if (draft.kind === 'number' && (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(draft.value) ||
      !Number.isFinite(Number(draft.value)))) throw new Error(address(position) + ' 需要有效数值。');
  if (draft.kind === 'boolean' && !/^(?:TRUE|FALSE)$/i.test(draft.value)) {
    throw new Error(address(position) + ' 的布尔值请输入 TRUE 或 FALSE。');
  }
  if (!record) {
    const node = newElement(sheet.table, 'row');
    node.setAttribute('r', String(row));
    sheet.table.insertBefore(node, following(sheet.rows, row)?.node ?? null);
    record = { node, cells: new Map() };
    sheet.rows.set(row, record);
  }
  if (!cell) {
    cell = newElement(record.node, 'c');
    cell.setAttribute('r', address(position));
    record.node.insertBefore(cell, following(record.cells, col) ?? first(record.node, 'extLst') ?? null);
    record.cells.set(col, cell);
  }
  for (const child of childElements(cell).filter(child => ['v', 'is'].includes(child.localName))) child.remove();
  cell.removeAttribute('t');
  if (isEmpty) return;
  const extension = first(cell, 'extLst') ?? null;
  if (draft.kind === 'text') {
    cell.setAttribute('t', 'inlineStr');
    const inline = newElement(cell, 'is');
    const text = newElement(inline, 't', draft.value);
    text.setAttributeNS(xmlNS, 'xml:space', 'preserve');
    inline.append(text);
    cell.insertBefore(inline, extension);
  } else if (draft.kind === 'boolean') {
    cell.setAttribute('t', 'b');
    cell.insertBefore(newElement(cell, 'v', draft.value.toUpperCase() === 'TRUE' ? '1' : '0'), extension);
  } else {
    cell.insertBefore(newElement(cell, 'v', draft.value), extension);
  }
  const dimension = first(sheet.xml.documentElement, 'dimension');
  const limits = dimension?.getAttribute('ref')?.split(':').map(parseAddress);
  if (limits?.length && limits.every(Boolean)) {
    const [start, end = start] = limits;
    const low = address({ row: Math.min(start.row, row), col: Math.min(start.col, col) });
    const high = address({ row: Math.max(end.row, row), col: Math.max(end.col, col) });
    dimension.setAttribute('ref', low === high ? low : low + ':' + high);
  }
}

async function readOffice(buffer) {
  const zip = await openZip(buffer);
  const root = [...(await relationships(zip)).values()].find(rel => rel.kind === 'officeDocument');
  if (!root) throw new Error('文件缺少 Office 正文。');
  const xml = await readXML(zip, root.path);
  if (type === 'docx') return { zip, path: root.path, xml, paragraphs: paragraphs(xml) };
  const workbook = xml.documentElement;
  if (workbook.localName !== 'workbook' || !sheetNamespaces.has(workbook.namespaceURI)) {
    throw new Error('无法读取 Excel 工作簿。');
  }
  const links = await relationships(zip, root.path);
  const sheets = childElements(first(workbook, 'sheets'), 'sheet').flatMap(node => {
    const id = [...node.attributes].find(attr => attr.localName === 'id' && attr.namespaceURI?.endsWith('/relationships'));
    const link = links.get(id?.value);
    return link?.kind === 'worksheet' ? [{ name: node.getAttribute('name'), path: link.path }] : [];
  });
  if (!sheets.length) throw new Error('此工作簿没有可编辑的工作表。');
  const shared = [...links.values()].find(rel => rel.kind === 'sharedStrings');
  const strings = shared ? childElements((await readXML(zip, shared.path)).documentElement, 'si').map(stringText) : [];
  return { zip, path: root.path, xml, sheets, strings, cache: new Map() };
}

async function sheetModel(office, location) {
  if (!office.cache.has(location)) {
    office.cache.set(location, parseSheet(await readXML(office.zip, location)));
  }
  return office.cache.get(location);
}

function status(text, error = false) {
  $('status').textContent = text;
  $('status').dataset.error = String(error);
}

const send = (type, payload = {}) => parent.postMessage({ type, ...payload }, location.origin);

function refreshDirty() {
  const hasEdits = wordEdits.size > 0 || [...excelEdits.values()].some(cells => cells.size > 0);
  $('save').disabled = !hasEdits || saving || loadingSheet;
  if (dirty === hasEdits) return;
  dirty = hasEdits;
  if (dirty) status('有未保存的修改。');
  send('office-editor-dirty', { dirty });
}

function showParagraphs() {
  const rows = document.createDocumentFragment();
  for (const [index, item] of model.paragraphs.entries()) {
    const label = document.createElement('label');
    label.className = 'paragraph';
    const heading = document.createElement('span');
    heading.textContent = (item.tabular ? '表格 · ' : '') + '段落 ' + (index + 1) + (item.editable ? '' : ' · 只读');
    const field = document.createElement('textarea');
    field.rows = Math.min(6, Math.ceil(item.text.length / 120) || 1);
    field.maxLength = 32_767;
    field.value = item.text;
    field.readOnly = !item.editable;
    field.dataset.paragraph = String(index);
    field.addEventListener('input', () => {
      const value = field.value.replace(/[\r\n\t]/g, ' ');
      if (value !== field.value) field.value = value;
      if (value === model.paragraphs[index].text) wordEdits.delete(index);
      else wordEdits.set(index, value);
      refreshDirty();
    });
    label.append(heading, field);
    rows.append(label);
  }
  $('paragraphs').replaceChildren(rows);
}

const currentSheet = () => model.cache.get(activeSheet);

function displayCell(position) {
  const initial = readCell(currentSheet(), position, model.strings);
  return excelEdits.get(activeSheet)?.get(address(position)) ?? initial;
}

function updateCellFields() {
  const value = displayCell(selection);
  $('address').value = address(selection);
  $('cell-kind').value = value.kind;
  $('cell-kind').disabled = !!value.locked;
  $('cell-value').value = value.value;
  $('cell-value').disabled = value.kind === 'empty' || !!value.locked;
  $('cell-note').textContent = value.locked ?? (value.kind === 'empty' ? '选择类型后输入内容。' : '');
  $('cell-note').hidden = !$('cell-note').textContent;
}

function makeElement(name, value) {
  const element = document.createElement(name);
  if (value !== undefined) element.textContent = value;
  return element;
}

function drawSheet() {
  const startRow = 1 + Math.floor((selection.row - 1) / rowsPerPage) * rowsPerPage;
  const lastRow = Math.min(startRow + rowsPerPage - 1, maxWorkbookRow);
  const firstCol = 1 + Math.floor((selection.col - 1) / columnsPerPage) * columnsPerPage;
  const lastCol = Math.min(firstCol + columnsPerPage - 1, maxWorkbookColumn);
  const heading = makeElement('tr');
  heading.append(makeElement('th', '行'));
  for (let col = firstCol; col <= lastCol; col++) heading.append(makeElement('th', columnName(col)));
  const head = makeElement('thead');
  head.append(heading);
  const body = makeElement('tbody');
  for (let row = startRow; row <= lastRow; row++) {
    const tr = makeElement('tr');
    tr.append(makeElement('th', String(row)));
    for (let col = firstCol; col <= lastCol; col++) {
      const position = { row, col };
      const id = address(position);
      const value = displayCell(position).value;
      const cell = makeElement('button', value);
      cell.type = 'button';
      cell.dataset.cell = id;
      cell.dataset.changed = String(excelEdits.get(activeSheet)?.has(id) ?? false);
      cell.setAttribute('aria-label', id + (value ? '，' + value.slice(0, 160) : '，空单元格'));
      cell.setAttribute('aria-pressed', String(row === selection.row && col === selection.col));
      cell.addEventListener('click', () => {
        selection = position;
        const selected = $('cell-grid').querySelector('[aria-pressed="true"]');
        selected?.setAttribute('aria-pressed', 'false');
        cell.setAttribute('aria-pressed', 'true');
        updateCellFields();
      });
      const td = makeElement('td');
      td.append(cell);
      tr.append(td);
    }
    body.append(tr);
  }
  $('cell-grid').replaceChildren(head, body);
  $('prev').disabled = startRow === 1;
  $('next').disabled = lastRow === maxWorkbookRow;
  updateCellFields();
}

function rememberCell() {
  const initial = readCell(currentSheet(), selection, model.strings);
  if (initial.locked) return;
  const key = address(selection);
  const kind = $('cell-kind').value;
  const value = kind === 'empty' ? '' : $('cell-value').value;
  if (!excelEdits.has(activeSheet)) excelEdits.set(activeSheet, new Map());
  const edits = excelEdits.get(activeSheet);
  if (initial.kind === kind && initial.value === value) edits.delete(key);
  else edits.set(key, { kind, value });
  const button = $('cell-grid').querySelector('[data-cell="' + key + '"]');
  button.textContent = value;
  button.setAttribute('aria-label', key + (value ? '，' + value.slice(0, 160) : '，空单元格'));
  button.dataset.changed = String(edits.has(key));
  refreshDirty();
}

async function showWorksheet(location) {
  if (saving || loadingSheet) return;
  loadingSheet = true;
  $('content').inert = true;
  refreshDirty();
  try {
    await sheetModel(model, location);
    activeSheet = location;
    selection = { row: 1, col: 1 };
    drawSheet();
  } catch (error) {
    $('sheet').value = activeSheet ?? '';
    status(error.message, true);
  } finally {
    loadingSheet = false;
    $('content').inert = false;
    refreshDirty();
  }
}

function jump() {
  const requested = parseAddress($('address').value);
  if (!requested) return status('请输入 A1 格式的单元格位置。', true);
  selection = requested;
  drawSheet();
}

async function buildChanges() {
  // Use a fresh package so a failed save or conflict never mutates the editor baseline.
  const next = await readOffice(bytes);
  if (type === 'docx') {
    for (const [index, value] of wordEdits) wordText(next.paragraphs[index], value);
    next.zip.file(next.path, serializer.serializeToString(next.xml));
    next.paragraphs = paragraphs(next.xml);
  } else {
    for (const [location, edits] of excelEdits) {
      if (!edits.size) continue;
      const sheet = await sheetModel(next, location);
      for (const [key, draft] of edits) writeCell(sheet, parseAddress(key), draft, next.strings);
      next.zip.file(location, serializer.serializeToString(sheet.xml));
    }
    const workbook = next.xml.documentElement;
    let calc = first(workbook, 'calcPr');
    if (!calc) {
      calc = newElement(workbook, 'calcPr');
      const trailing = ['oleSize', 'customWorkbookViews', 'pivotCaches', 'smartTagPr', 'smartTagTypes',
        'webPublishing', 'fileRecoveryPr', 'webPublishObjects', 'extLst'];
      const before = childElements(workbook).find(element => trailing.includes(element.localName));
      workbook.insertBefore(calc, before ?? null);
    }
    calc.setAttribute('fullCalcOnLoad', '1');
    next.zip.file(next.path, serializer.serializeToString(next.xml));
    await sheetModel(next, activeSheet);
  }
  return { next, saved: await next.zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE' }) };
}

async function checked(response) {
  if (response.ok) return response;
  const detail = await response.json().catch(() => undefined);
  throw new Error(typeof detail?.error === 'string' ? detail.error : '请求失败（HTTP ' + response.status + '）。');
}

async function save() {
  if (!model || saving || loadingSheet || !dirty) return;
  saving = true;
  send('office-editor-saving', { saving });
  $('content').inert = true;
  $('close').disabled = true;
  refreshDirty();
  status('正在保存…');
  try {
    const { next, saved } = await buildChanges();
    const url = new URL(fileURL);
    url.searchParams.set('revision', revision);
    const response = await checked(await fetch(url, {
      method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: saved,
    }));
    const result = await response.json();
    if (!/^[a-f0-9]{64}$/.test(result.revision)) throw new Error('远端保存响应缺少文件版本。');
    bytes = saved;
    revision = result.revision;
    model = next;
    wordEdits.clear();
    excelEdits.clear();
    refreshDirty();
    if (type === 'xlsx') drawSheet();
    status('已保存到远端。');
    send('office-editor-saved');
  } catch (error) {
    status(error.message, true);
  } finally {
    saving = false;
    send('office-editor-saving', { saving });
    $('content').inert = false;
    $('close').disabled = false;
    refreshDirty();
  }
}

function closeEditor() {
  if (saving || (dirty && !window.confirm('放弃此文件的未保存修改？'))) return;
  send('office-editor-close');
}

$('save').addEventListener('click', () => void save());
$('close').addEventListener('click', closeEditor);
$('sheet').addEventListener('change', event => void showWorksheet(event.target.value));
$('jump').addEventListener('click', jump);
$('address').addEventListener('keydown', event => { if (event.key === 'Enter') jump(); });
$('prev').addEventListener('click', () => {
  selection = { ...selection, row: Math.max(1, selection.row - rowsPerPage) };
  drawSheet();
});
$('next').addEventListener('click', () => {
  selection = { ...selection, row: Math.min(maxWorkbookRow, selection.row + rowsPerPage) };
  drawSheet();
});
$('cell-kind').addEventListener('change', () => {
  const kind = $('cell-kind').value;
  if (kind === 'empty') $('cell-value').value = '';
  $('cell-value').disabled = kind === 'empty';
  $('cell-note').hidden = true;
  rememberCell();
  if (kind !== 'empty') $('cell-value').focus();
});
$('cell-value').addEventListener('input', rememberCell);
window.addEventListener('message', event => {
  if (event.origin !== location.origin || event.source !== parent) return;
  if (event.data?.type === 'office-editor-save') void save();
  else if (event.data?.type === 'office-editor-request-close') closeEditor();
});
window.addEventListener('keydown', event => {
  if (event.key === 'F2') {
    event.preventDefault();
    closeEditor();
  } else if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault();
    if (!event.repeat) void save();
  }
});

try {
  const params = new URLSearchParams(location.search);
  type = params.get('type');
  const root = params.get('root');
  const path = params.get('path');
  if (!['docx', 'xlsx'].includes(type) || !root || !path) throw new Error('编辑地址无效。');
  fileURL = new URL('/api/remote-file', location.origin);
  fileURL.search = new URLSearchParams({ root, path });
  const download = new URL(fileURL);
  download.searchParams.set('action', 'download');
  const original = await checked(await fetch(download, { cache: 'no-store' }));
  bytes = await original.arrayBuffer();
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  revision = Array.from(new Uint8Array(digest), value => value.toString(16).padStart(2, '0')).join('');
  model = await readOffice(bytes);
  if (type === 'docx') {
    showParagraphs();
    $('word').hidden = false;
  } else {
    $('sheet').replaceChildren(...model.sheets.map(sheet => new Option(sheet.name, sheet.path)));
    activeSheet = $('sheet').value;
    await sheetModel(model, activeSheet);
    drawSheet();
    $('excel').hidden = false;
  }
  $('content').hidden = false;
  status('');
} catch (error) {
  status('无法打开编辑器。' + error.message, true);
}
