// Bounds are in PDF user space. PDF.js applies the page's CropBox and rotation.
export async function recognizeTextRegion(page, bounds, { signal } = {}) {
  const viewport = page.getViewport({ scale: 1 });
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)) {
    throw new Error('选区无效');
  }
  const [x1, y1, x2, y2] = viewport.convertToViewportRectangle(bounds);
  const left = Math.max(0, Math.min(x1, x2));
  const top = Math.max(0, Math.min(y1, y2));
  const width = Math.min(viewport.width, Math.max(x1, x2)) - left;
  const height = Math.min(viewport.height, Math.max(y1, y2)) - top;
  if (width <= 0 || height <= 0) throw new Error('选区位于页面之外');

  const scale = Math.min(4, 3600 / width, 1200 / height, Math.sqrt(2_000_000 / (width * height)));
  const pixelsWide = Math.ceil(width * scale);
  const pixelsHigh = Math.ceil(height * scale);
  const padding = 8;
  const canvas = document.createElement('canvas');
  canvas.width = pixelsWide + 2 * padding;
  canvas.height = pixelsHigh + 2 * padding;
  const context = canvas.getContext('2d', { alpha: false });
  context.fillStyle = 'white';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.beginPath();
  context.rect(padding, padding, pixelsWide, pixelsHigh);
  context.clip();

  const lifetime = new AbortController();
  const canceled = lifetime.signal;
  const stop = () => lifetime.abort();
  let rendering;
  let worker;
  async function recognize() {
    canceled.throwIfAborted();
    rendering = page.render({
      canvas, canvasContext: context, viewport: page.getViewport({ scale }),
      transform: [1, 0, 0, 1, padding - left * scale, padding - top * scale],
    });
    await rendering.promise;
    rendering = undefined;
    const image = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!image) throw new Error('无法读取选区');
    canceled.throwIfAborted();
    worker = new Worker('/vendor/ocr/recognize.mjs', { type: 'module' });
    return await new Promise((resolve, reject) => {
      const fail = () => reject(new Error('选区文字识别未完成'));
      worker.onerror = fail;
      worker.onmessageerror = fail;
      worker.onmessage = ({ data }) => typeof data?.text === 'string' ? resolve(data.text) : fail();
      worker.postMessage(image);
    });
  }

  const aborted = new Promise((_, reject) => {
    canceled.addEventListener('abort', () => reject(canceled.reason), { once: true });
  });
  const timer = setTimeout(stop, 30_000);
  signal?.addEventListener('abort', stop, { once: true });
  window.addEventListener('pagehide', stop, { once: true });
  try {
    if (signal?.aborted) stop();
    return await Promise.race([aborted, recognize()]);
  } finally {
    clearTimeout(timer);
    window.removeEventListener('pagehide', stop);
    signal?.removeEventListener('abort', stop);
    rendering?.cancel();
    worker?.terminate();
    canvas.width = canvas.height = 0;
  }
}
