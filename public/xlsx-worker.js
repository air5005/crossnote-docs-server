importScripts('/vendor/exceljs.js');

const pageSize = { rows: 50, columns: 12 };
const maxFileBytes = 16 * 1024 * 1024;
const ignoredNodes = [
  'sheetViews', 'autoFilter', 'mergeCells', 'rowBreaks', 'pageMargins',
  'dataValidations', 'pageSetup', 'headerFooter', 'printOptions', 'picture',
  'drawing', 'sheetProtection', 'tableParts', 'conditionalFormatting', 'extLst',
];
let sheets = [];
let ranges = [];

function usedRange(sheet) {
  const range = { name: sheet.name, rows: 0, columns: 0 };
  sheet.eachRow((row, number) => {
    range.rows = number;
    row.eachCell((_cell, column) => { range.columns = Math.max(range.columns, column); });
  });
  return range;
}

function plainText(value) {
  if (value == null) return '';
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? '' : value.toISOString();
  if (typeof value !== 'object') return String(value);
  if (Array.isArray(value.richText)) return value.richText.map(({ text }) => text).join('');
  return String(value.error ?? value.text ?? '');
}

function cellText(cell) {
  const value = cell?.value;
  if (value && (value.formula !== undefined || value.sharedFormula !== undefined)) {
    // The ExcelJS value projection drops falsy formula results, including 0 and false.
    const result = cell.result;
    if (result != null) return plainText(result);
    try {
      return `=${cell.formula ?? value.formula ?? value.sharedFormula}`;
    } catch {
      return `=${value.formula ?? value.sharedFormula}`;
    }
  }
  return plainText(value);
}

async function load(path, root) {
  const query = new URLSearchParams({ path });
  if (root !== null && root !== undefined) query.set('root', root);
  const response = await fetch(`/api/format?${query}`);
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new Error(detail?.error ?? `读取文件失败（HTTP ${response.status}）。`);
  }
  if (Number(response.headers.get('Content-Length')) > maxFileBytes) throw new Error('文件超过 16 MiB 预览上限。');
  const bytes = await response.arrayBuffer();
  if (bytes.byteLength > maxFileBytes) throw new Error('文件超过 16 MiB 预览上限。');

  const workbook = new ExcelJS.Workbook();
  try {
    await workbook.xlsx.load(bytes, { ignoreNodes: ignoredNodes });
  } catch {
    throw new Error('工作簿格式无效、文件已损坏或受到加密保护。');
  }
  sheets = workbook.worksheets;
  ranges = sheets.map(usedRange);
}

function getPage(index, row, column) {
  const sheet = sheets[index];
  const range = ranges[index];
  const rowCount = Math.max(0, Math.min(pageSize.rows, range.rows - row + 1));
  const columnCount = Math.max(0, Math.min(pageSize.columns, range.columns - column + 1));
  const values = Array.from({ length: rowCount }, (_, y) => {
    const source = sheet.findRow(row + y);
    return Array.from({ length: columnCount }, (_, x) => cellText(source?.findCell(column + x)));
  });
  return { row, column, columnCount, values };
}

self.onmessage = async ({ data }) => {
  const { id, type } = data;
  try {
    if (type === 'load') {
      await load(data.path, data.root);
      self.postMessage({ id, sheets: ranges, pageSize });
    } else if (type === 'page') {
      self.postMessage({ id, ...getPage(data.sheet, data.row, data.column) });
    }
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
