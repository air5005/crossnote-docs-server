import { init } from '/vendor/pdfium.mjs';
import { listTextObjects, replaceTextObject } from './pdf-body-engine.mjs';
import { replaceTextRegion } from './pdf-region-engine.mjs';

const maxBytes = 64 * 1024 * 1024;
let documentBytes;
let engine;
let font;

async function asset(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('缺少 PDF 编辑组件，请检查安装包是否完整。');
  return new Uint8Array(await response.arrayBuffer());
}

async function initialize() {
  const pdfium = await init({ wasmBinary: await asset('/vendor/pdfium.wasm') });
  pdfium.PDFiumExt_Init();
  return pdfium;
}

self.onmessage = async ({ data }) => {
  if (data.action === 'load') {
    documentBytes = data.blob;
    return;
  }
  try {
    if (documentBytes instanceof Blob) {
      if (documentBytes.size > maxBytes) throw new Error('PDF 编辑支持 64 MiB 以内的文件。');
      documentBytes = documentBytes.arrayBuffer().then(buffer => new Uint8Array(buffer));
    }
    engine ??= initialize();
    const [pdfium, bytes] = await Promise.all([engine, documentBytes]);
    let result;
    if (data.action === 'list') {
      result = listTextObjects(pdfium, bytes, data.args.pageNumber);
    } else if (data.action === 'replace' || data.action === 'region') {
      const replace = data.action === 'replace' ? replaceTextObject : replaceTextRegion;
      let edited;
      try {
        edited = replace(pdfium, bytes, data.args, await font);
      } catch (error) {
        if (error.code !== 'PDF_FONT_REQUIRED') throw error;
        font ??= asset('/vendor/pdf-body-font.ttf');
        edited = replace(pdfium, bytes, data.args, await font);
      }
      if (edited.byteLength > maxBytes) throw new Error('编辑后的 PDF 超过 64 MiB，请缩小文件后再试。');
      result = new Blob([edited], { type: 'application/pdf' });
    } else {
      throw new Error('未知的 PDF 正文操作。');
    }
    self.postMessage({ id: data.id, result });
  } catch (error) {
    self.postMessage({ id: data.id, error: error.message || '无法处理这页 PDF 正文。' });
  }
};
