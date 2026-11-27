(() => {
  const parentOrigin = new URL(location.href).origin;
  const message = document.querySelector('#word-message');
  const toolbar = document.querySelector('#word-toolbar');
  const layout = document.querySelector('#word-layout');
  const pages = document.querySelector('#word-pages');
  const outline = document.querySelector('#word-outline');
  const outlineToggle = document.querySelector('#word-outline-toggle');
  const outlineList = document.querySelector('#word-outline-list');
  const outlineEmpty = document.querySelector('#word-outline-empty');
  const compact = window.matchMedia('(max-width: 780px)');
  let received = false;
  let selectedHeading;

  function showOutline(open) {
    outline.hidden = !open;
    outlineToggle.setAttribute('aria-expanded', String(open));
  }

  function renderOutline(headings) {
    const entries = headings.map(({ element, text, level }) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'word-outline-link';
      button.textContent = text;
      button.style.setProperty('--outline-indent', `${Math.min(level - 1, 5) * 10}px`);
      button.addEventListener('click', () => {
        selectedHeading?.removeAttribute('aria-current');
        selectedHeading = button;
        button.setAttribute('aria-current', 'location');
        element.scrollIntoView({ block: 'start', inline: 'nearest' });
        if (compact.matches) {
          showOutline(false);
          outlineToggle.focus({ preventScroll: true });
        }
      });
      item.append(button);
      return item;
    });

    outlineList.replaceChildren(...entries);
    outlineList.hidden = !entries.length;
    outlineEmpty.hidden = !!entries.length;
    toolbar.hidden = false;
    showOutline(!!entries.length && !compact.matches);
  }

  outlineToggle.addEventListener('click', () => showOutline(outline.hidden));

  function showError(text) {
    message.textContent = text;
    message.hidden = false;
    message.dataset.kind = 'error';
    toolbar.hidden = true;
    layout.hidden = true;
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
      if (typeof window.docx?.parseAsync !== 'function' || typeof window.docx.renderDocument !== 'function') {
        throw new Error('Word 预览组件加载失败');
      }
      layout.hidden = false;
      const options = { renderAltChunks: false };
      const parsed = await window.docx.parseAsync(event.data.bytes, options);
      try {
        window.docxOutline.markHeadings(parsed);
      } catch (error) {
        console.warn('无法提取 Word 文档目录', error);
      }
      await window.docx.renderDocument(parsed, pages, undefined, options);
      message.hidden = true;
      parent.postMessage({ type: 'docx-rendered' }, parentOrigin);
      try {
        renderOutline(window.docxOutline.collectHeadings(pages));
      } catch (error) {
        console.warn('无法提取 Word 文档目录', error);
        renderOutline([]);
      }
    } catch {
      showError('无法显示这个 DOCX 文件，请确认文件可用。');
    }
  });

  pages.addEventListener('click', (event) => {
    const link = event.target instanceof Element && event.target.closest('a[href]');
    if (!link) return;
    event.preventDefault();
    const href = link.getAttribute('href');
    if (href?.[0] !== '#' || href.length < 2) return;
    try {
      const target = document.getElementById(decodeURIComponent(href.slice(1)));
      if (target && pages.contains(target)) target.scrollIntoView({ block: 'start', inline: 'nearest' });
    } catch {
      // Ignore invalid bookmark references.
    }
  });

  parent.postMessage({ type: 'docx-ready' }, parentOrigin);
})();
