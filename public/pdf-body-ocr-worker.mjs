import Tesseract from './tesseract.mjs';

// This worker owns Tesseract's nested worker so cancellation also stops model loading.
self.onmessage = async ({ data: image }) => {
  let worker;
  try {
    const assets = new URL('./', self.location.href).href;
    worker = await Tesseract.createWorker(['chi_sim', 'eng'], Tesseract.OEM.LSTM_ONLY, {
      workerPath: new URL('worker.min.js', assets).href,
      corePath: assets,
      langPath: assets,
      workerBlobURL: false,
      cacheMethod: 'none',
      errorHandler: () => self.postMessage({ error: true }),
    });
    await worker.setParameters({ tessedit_pageseg_mode: Tesseract.PSM.SINGLE_LINE, user_defined_dpi: '300' });
    const { data } = await worker.recognize(image, {}, { text: true });
    // Tesseract inserts word separators between Chinese tokens on a continuous line.
    self.postMessage({ text: data.text.trim().replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, '') });
  } catch {
    self.postMessage({ error: true });
  } finally {
    await worker?.terminate();
  }
};
