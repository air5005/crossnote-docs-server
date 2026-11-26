(() => {
  const parentOrigin = new URL(location.href).origin;
  const message = document.querySelector('#word-message');
  const pages = document.querySelector('#word-pages');
  let received = false;

  function showError(text) {
    message.textContent = text;
    message.hidden = false;
    message.dataset.kind = 'error';
    pages.replaceChildren();
    parent.postMessage({ type: 'docx-failed' }, parentOrigin);
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== parent || event.origin !== parentOrigin || received) return;
    if (event.data?.type === 'docx-error') {
      received = true;
      showError('无法读取这个 Word 文件。');
      return;
    }
    if (event.data?.type !== 'docx-data' || !(event.data.bytes instanceof ArrayBuffer)) return;
    received = true;

    try {
      if (typeof window.docx?.renderAsync !== 'function') {
        throw new Error('Word 预览组件加载失败');
      }
      await window.docx.renderAsync(event.data.bytes, pages, undefined, {
        renderAltChunks: false,
      });
      message.hidden = true;
      parent.postMessage({ type: 'docx-rendered' }, parentOrigin);
    } catch {
      showError('无法显示这个 DOCX 文件，请确认文件可用。');
    }
  });

  pages.addEventListener('click', (event) => {
    if (event.target instanceof Element && event.target.closest('a[href]')) event.preventDefault();
  });

  parent.postMessage({ type: 'docx-ready' }, parentOrigin);
})();
