import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { access, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import test from 'node:test';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import puppeteer from 'puppeteer-core';

const require = createRequire(import.meta.url);
const wordNS = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const relNS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const packageNS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const rootRels = (target) => `<Relationships xmlns="${packageNS}"><Relationship Id="rId1" Type="${relNS}/officeDocument" Target="${target}"/></Relationships>`;
const revision = (value) => createHash('sha256').update(value).digest('hex');

test('edits Word paragraphs and Excel cells in place while preserving other OOXML parts', async (t) => {
  const executablePath = puppeteer.executablePath('chrome');
  try { await access(executablePath); } catch { return t.skip('Chrome is unavailable'); }

  const word = new JSZip();
  word.file('_rels/.rels', rootRels('word/document.xml'));
  word.file('[Content_Types].xml', `<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
    <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
    <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
    <Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/>
  </Types>`);
  word.file('word/document.xml', `<w:document xmlns:w="${wordNS}"><w:body>
    <w:p><w:r><w:rPr><w:b/></w:rPr><w:t>Title</w:t></w:r><w:r><w:t xml:space="preserve"> body</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Table cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body></w:document>`);
  word.file('word/_rels/document.xml.rels', `<Relationships xmlns="${packageNS}">
    <Relationship Id="rId1" Type="${relNS}/styles" Target="styles.xml"/>
  </Relationships>`);
  const styles = `<w:styles xmlns:w="${wordNS}"><w:style w:type="paragraph" w:styleId="Normal"><w:name w:val="Normal"/></w:style></w:styles>`;
  word.file('word/styles.xml', styles);
  const excel = new ExcelJS.Workbook();
  const main = excel.addWorksheet('Main');
  main.getCell('A1').value = 'Initial shared text';
  main.getCell('A1').font = { bold: true };
  main.getCell('B1').value = { formula: 'LEN(A1)', result: 19 };
  excel.addWorksheet('Other').getCell('A1').value = 7;
  const originalExcel = Buffer.from(await excel.xlsx.writeBuffer());
  const originalZip = await JSZip.loadAsync(originalExcel);
  const otherSheet = await originalZip.file('xl/worksheets/sheet2.xml').async('string');

  const docs = new Map([
    ['note.docx', await word.generateAsync({ type: 'nodebuffer' })],
    ['report.xlsx', originalExcel],
  ]);
  let conflict = false;
  const staticFiles = new Map([
    ['/office-editor.html', ['html', new URL('../public/office-editor.html', import.meta.url)]],
    ['/office-editor.mjs', ['javascript', new URL('../public/office-editor.mjs', import.meta.url)]],
    ['/office-editor.css', ['css', new URL('../public/office-editor.css', import.meta.url)]],
    ['/vendor/jszip.js', ['javascript', require.resolve('jszip/dist/jszip.min.js')]],
  ]);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const asset = staticFiles.get(url.pathname);
    if (asset) {
      try { res.setHeader('Content-Type', 'text/' + asset[0]); res.end(await readFile(asset[1])); }
      catch { res.writeHead(404).end(); }
      return;
    }
    const name = url.searchParams.get('path');
    const file = docs.get(name);
    if (url.pathname !== '/api/remote-file' || !file) return res.writeHead(404).end();
    if (req.method === 'GET' && url.searchParams.get('action') === 'download') return res.end(file);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (conflict || url.searchParams.get('revision') !== revision(file)) {
      res.setHeader('Content-Type', 'application/json');
      res.writeHead(409).end(JSON.stringify({ error: '原文件已被修改' }));
      return;
    }
    const bytes = Buffer.concat(chunks);
    docs.set(name, bytes);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ revision: revision(bytes), size: bytes.length }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await puppeteer.launch({ executablePath, args: ['--no-sandbox'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(8_000);
  const open = (type, path) => page.goto(origin + '/office-editor.html?' + new URLSearchParams({ type, path, root: 'remote:test' }));
  const change = (selector, value) => page.$eval(selector, (field, text) => {
    field.value = text;
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
  const save = async () => {
    await page.click('#office-save');
    await page.waitForFunction(() => document.getElementById('office-status').textContent.includes('已保存'));
  };

  await open('docx', 'note.docx');
  await page.waitForSelector('textarea[data-paragraph="0"]');
  assert.equal(await page.$eval('textarea[data-paragraph="1"]', el => el.value), 'Table cell');
  await change('textarea[data-paragraph="0"]', 'Heading body');
  await save();
  const savedWord = await JSZip.loadAsync(docs.get('note.docx'));
  assert.equal(await savedWord.file('word/styles.xml').async('string'), styles);
  const xml = await savedWord.file('word/document.xml').async('string');
  assert.match(xml, /<w:b\/><\/w:rPr><w:t[^>]*>Heading<\/w:t>/);
  assert.match(xml, /Table cell/);

  await open('xlsx', 'report.xlsx');
  await page.waitForFunction(() => document.getElementById('office-cell-value').value === 'Initial shared text');
  assert.equal(await page.$$eval('#office-sheet option', options => options.length), 2);
  await change('#office-cell-value', 'Updated text');
  const jump = async (cell) => {
    await change('#office-address', cell);
    await page.click('#office-jump');
  };
  await jump('AA32');
  await page.select('#office-cell-kind', 'number');
  await change('#office-cell-value', '12.25');
  await save();
  const savedExcel = await JSZip.loadAsync(docs.get('report.xlsx'));
  assert.equal(await savedExcel.file('xl/worksheets/sheet2.xml').async('string'), otherSheet);
  const sheet = await savedExcel.file('xl/worksheets/sheet1.xml').async('string');
  assert.match(sheet, /r="A1" s="\d+" t="inlineStr"/);
  assert.match(sheet, /Updated text/);
  assert.match(sheet, /<f>LEN\(A1\)<\/f>/);
  const restored = new ExcelJS.Workbook();
  await restored.xlsx.load(docs.get('report.xlsx'));
  assert.equal(restored.getWorksheet('Main').getCell('AA32').value, 12.25);
  assert.equal(restored.getWorksheet('Main').getCell('A1').font.bold, true);
  await jump('A1');
  conflict = true;
  await change('#office-cell-value', 'Keep this draft');
  await page.click('#office-save');
  await page.waitForFunction(() => document.getElementById('office-status').textContent.includes('原文件已被修改'));
  assert.equal(await page.$eval('#office-cell-value', el => el.value), 'Keep this draft');
});
