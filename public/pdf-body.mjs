let currentBlob;
let worker;
let sequence = 0;
const pending = new Map();

function closeWorker(reason) {
  worker?.terminate();
  worker = undefined;
  currentBlob = undefined;
  for (const request of pending.values()) {
    clearTimeout(request.timeout);
    request.reject(new Error(reason));
  }
  pending.clear();
}

function request(blob, action, args) {
  if (blob !== currentBlob) {
    closeWorker('PDF 页面已更新');
    worker = new Worker(new URL('./pdf-body-worker.mjs', import.meta.url), { type: 'module' });
    currentBlob = blob;
    worker.onmessage = ({ data }) => {
      const task = pending.get(data.id);
      if (!task) return;
      clearTimeout(task.timeout);
      pending.delete(data.id);
      if (data.error) task.reject(new Error(data.error));
      else task.resolve(data.result);
    };
    worker.onerror = () => closeWorker('正文编辑组件加载失败，请刷新文档库后重试。');
    worker.postMessage({ action: 'load', blob });
  }
  const id = ++sequence;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => closeWorker('正文处理超时，请重试或选择较小的 PDF。'), 60_000);
    pending.set(id, { resolve, reject, timeout });
    worker.postMessage({ id, action, args });
  });
}

export function listTextObjects(blob, pageNumber) {
  return request(blob, 'list', { pageNumber });
}

export function replaceTextObject(blob, selection) {
  return request(blob, 'replace', selection);
}

export function replaceTextRegion(blob, selection) {
  return request(blob, 'region', selection);
}

window.addEventListener('pagehide', () => closeWorker('PDF 编辑已关闭'));
