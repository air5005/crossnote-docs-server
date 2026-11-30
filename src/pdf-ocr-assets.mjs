import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);

export function pdfOcrAssets() {
  const assets = new Map([
    ['/vendor/ocr/recognize.mjs', fileURLToPath(new URL('../public/pdf-body-ocr-worker.mjs', import.meta.url))],
    ['/vendor/ocr/tesseract.mjs', require.resolve('tesseract.js/dist/tesseract.esm.min.js')],
    ['/vendor/ocr/worker.min.js', require.resolve('tesseract.js/dist/worker.min.js')],
  ]);
  for (const name of ['tesseract-core-lstm.wasm.js', 'tesseract-core-simd-lstm.wasm.js']) {
    assets.set('/vendor/ocr/' + name, require.resolve('tesseract.js-core/' + name));
  }
  for (const language of ['chi_sim', 'eng']) {
    const name = language + '.traineddata.gz';
    assets.set('/vendor/ocr/' + name, [
      require.resolve('@tesseract.js-data/' + language + '/4.0.0_best_int/' + name),
      'application/octet-stream',
    ]);
  }
  return assets;
}
