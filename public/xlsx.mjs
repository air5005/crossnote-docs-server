const toolbar = document.querySelector('#xlsx-toolbar');
const sheetSelect = document.querySelector('#xlsx-sheet');
const pagination = document.querySelector('#xlsx-pagination');
const rangeLabel = document.querySelector('#xlsx-range');
const status = document.querySelector('#xlsx-status');
const content = document.querySelector('#xlsx-content');

let worker;
let timer;
let requestId = 0;
let sheets;
let pageSize;

function stop() {
  clearTimeout(timer);
  worker?.terminate();
  worker = undefined;
}

function fail(message) {
  stop();
  toolbar.hidden = true;
  content.replaceChildren();
  content.removeAttribute('aria-busy');
  status.dataset.error = 'true';
  status.hidden = false;
  status.textContent = `无法预览此工作簿。${message}`;
}

function request(type, data) {
  clearTimeout(timer);
  content.setAttribute('aria-busy', 'true');
  worker.postMessage({ id: ++requestId, type, ...data });
  timer = setTimeout(() => fail('读取超时。请尝试打开较小的工作簿。'), 30_000);
}

function columnName(index) {
  let name = '';
  for (let value = index; value > 0; value = Math.floor((value - 1) / 26)) {
    name = String.fromCharCode(65 + (value - 1) % 26) + name;
  }
  return name;
}

function paginatedAxis(label) {
  const controls = document.createElement('div');
  controls.className = 'xlsx-page-controls';
  const page = document.createElement('input');
  page.type = 'number';
  page.min = '1';
  page.value = '1';
  page.setAttribute('aria-label', `${label}页码`);
  const caption = document.createElement('label');
  caption.append(`${label}页`, page);
  const total = document.createElement('span');
  const previous = makeButton('‹', `上一个${label}页`, () => go(-1));
  const next = makeButton('›', `下一个${label}页`, () => go(1));
  controls.append(previous, caption, total, next);
  pagination.append(controls);

  function go(delta) {
    page.value = String(Number(page.value) + delta);
    showPage();
  }

  page.addEventListener('change', showPage);
  page.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') showPage();
  });

  return {
    reset(count) {
      page.value = '1';
      page.max = String(Math.max(1, count));
      total.textContent = `/ ${page.max}`;
    },
    read() {
      const current = Math.max(1, Math.min(Number(page.max), Math.trunc(page.valueAsNumber) || 1));
      page.value = String(current);
      previous.disabled = current <= 1;
      next.disabled = current >= Number(page.max);
      return current - 1;
    },
  };
}

function makeButton(text, label, act) {
  const button = document.createElement('button');
  button.type = 'button';
  button.textContent = text;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.addEventListener('click', act);
  return button;
}

const rowPages = paginatedAxis('行');
const columnPages = paginatedAxis('列');

function showSheet() {
  const { rows, columns } = sheets[Number(sheetSelect.value)];
  rowPages.reset(Math.ceil(rows / pageSize.rows));
  columnPages.reset(Math.ceil(columns / pageSize.columns));
  showPage();
}

function showPage() {
  const sheet = Number(sheetSelect.value);
  const { rows, columns } = sheets[sheet];
  pagination.hidden = !rows || !columns;
  content.replaceChildren();
  if (pagination.hidden) {
    clearTimeout(timer);
    requestId++;
    content.removeAttribute('aria-busy');
    rangeLabel.textContent = '';
    status.hidden = false;
    status.textContent = '此工作表没有数据。';
    return;
  }
  status.hidden = true;
  const row = rowPages.read() * pageSize.rows + 1;
  const column = columnPages.read() * pageSize.columns + 1;
  request('page', { sheet, row, column });
}

function header(row, scope, value) {
  const heading = document.createElement('th');
  heading.scope = scope;
  heading.textContent = value;
  row.append(heading);
}

function showTable({ row, column, columnCount, values }) {
  const table = document.createElement('table');
  table.className = 'xlsx-grid';
  table.setAttribute('aria-label', sheetSelect.selectedOptions[0].textContent);
  const columns = table.createTHead().insertRow();
  header(columns, 'col', '行号');
  for (let index = 0; index < columnCount; index++) header(columns, 'col', columnName(column + index));

  const body = table.createTBody();
  values.forEach((cells, index) => {
    const line = body.insertRow();
    header(line, 'row', String(row + index));
    for (const value of cells) line.insertCell().textContent = value;
  });
  const lastColumn = columnName(column + columnCount - 1);
  rangeLabel.textContent = `${row}–${row + values.length - 1} 行 · ${columnName(column)}–${lastColumn} 列`;
  content.replaceChildren(table);
  content.scrollTo(0, 0);
}

function receive({ data }) {
  if (data.id !== requestId) return;
  clearTimeout(timer);
  content.removeAttribute('aria-busy');
  if (data.error) fail(data.error);
  else if (data.sheets) {
    ({ sheets, pageSize } = data);
    if (!sheets.length) {
      stop();
      status.textContent = '工作簿没有工作表。';
      return;
    }
    sheets.forEach(({ name }, index) => sheetSelect.add(new Option(name, String(index))));
    toolbar.hidden = false;
    showSheet();
  } else showTable(data);
}

sheetSelect.addEventListener('change', showSheet);
window.addEventListener('pagehide', (event) => {
  if (!event.persisted) stop();
});

document.addEventListener('keydown', (event) => {
  if (window.parent === window || event.shiftKey || event.isComposing) return;
  const key = event.key.toLowerCase();
  const action = (event.ctrlKey || event.metaKey) && !event.altKey && key === 'p' ? 'open-file-picker'
    : event.altKey && !event.ctrlKey && !event.metaKey && key === 'w' ? 'close-tab' : null;
  if (!action) return;
  event.preventDefault();
  window.parent.postMessage({ command: '__serverAppShortcut', args: [action] }, location.origin);
});

const parameters = new URLSearchParams(location.search);
const path = parameters.get('path');
if (path) {
  try {
    worker = new Worker('/xlsx-worker.js');
    worker.addEventListener('message', receive);
    worker.addEventListener('error', () => fail('无法启动工作簿解析器。'));
    worker.addEventListener('messageerror', () => fail('无法读取工作表数据。'));
    request('load', { path, root: parameters.get('root') });
  } catch {
    fail('无法启动工作簿解析器。');
  }
} else fail('文档预览参数不完整。');
