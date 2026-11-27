(() => {
  const parentOrigin = new URL(location.href).origin;
  const message = document.querySelector('#word-message');
  const toolbar = document.querySelector('#word-toolbar');
  const layout = document.querySelector('#word-layout');
  const pages = document.querySelector('#word-pages');
  const viewMode = document.querySelector('#word-view-mode');
  const outline = document.querySelector('#word-outline');
  const outlineToggle = document.querySelector('#word-outline-toggle');
  const outlineList = document.querySelector('#word-outline-list');
  const outlineEmpty = document.querySelector('#word-outline-empty');
  const compact = window.matchMedia('(max-width: 780px)');
  let received = false;
  let headings = [];
  let activeHeading;
  let renderedPages = [];
  let naturalWidth = 0;
  let scale = 1;
  let jumpPosition;
  let pendingFrame = false;
  let fitRequested = false;

  function viewportTop() {
    return pages.getBoundingClientRect().top + pages.clientTop;
  }

  function moveDocumentTo(element) {
    pages.scrollTop += element.getBoundingClientRect().top - viewportTop() - 12;
    jumpPosition = pages.scrollTop;
  }

  function fitPageWidth() {
    if (!naturalWidth || !pages.clientWidth) return;
    const wrapper = pages.querySelector('.docx-wrapper');
    const padding = window.getComputedStyle(wrapper);
    const available = pages.clientWidth - parseFloat(padding.paddingLeft) - parseFloat(padding.paddingRight) - 2;
    if (!(available > 0)) return;

    const fit = Math.min(1.5, Math.floor(available / naturalWidth * 1000) / 1000);
    const next = viewMode.value === 'original' ? 1 : Math.max(.01, fit);
    if (next === scale) return;

    const top = viewportTop();
    // Anchor the visible page and its unscaled offset while changing zoom.
    const firstVisible = pages.scrollTop > 0 && renderedPages.find((page) => page.getBoundingClientRect().bottom > top);
    const offset = firstVisible ? (top - firstVisible.getBoundingClientRect().top) / scale : 0;
    pages.style.setProperty('--word-page-scale', String(next));
    scale = next;
    if (firstVisible) pages.scrollTop += firstVisible.getBoundingClientRect().top - top + offset * next;
    if (viewMode.value !== 'original') pages.scrollLeft = 0;
    jumpPosition = undefined;
  }

  function keepHeadingVisible() {
    if (outline.hidden || !activeHeading) return;
    const viewport = outline.getBoundingClientRect();
    const item = activeHeading.button.getBoundingClientRect();
    if (item.top < viewport.top + 8) outline.scrollTop += item.top - viewport.top - 8;
    else if (item.bottom > viewport.bottom - 8) outline.scrollTop += item.bottom - viewport.bottom + 8;
  }

  function selectHeading(entry) {
    if (activeHeading === entry) return;
    activeHeading?.button.removeAttribute('aria-current');
    activeHeading = entry;
    activeHeading?.button.setAttribute('aria-current', 'location');
    keepHeadingVisible();
  }

  function syncActiveHeading() {
    if (!headings.length || pages.scrollTop === jumpPosition) return;
    jumpPosition = undefined;
    const remaining = pages.scrollHeight - pages.clientHeight - pages.scrollTop;
    const nearEnd = remaining < 2 && pages.scrollTop > 0;
    const limit = nearEnd ? pages.getBoundingClientRect().bottom - 12 : viewportTop() + 56;
    let left = 0;
    let right = headings.length;
    while (left < right) {
      const middle = (left + right) >>> 1;
      if (headings[middle].element.getBoundingClientRect().top <= limit) left = middle + 1;
      else right = middle;
    }
    selectHeading(headings[left - 1]);
  }

  function scheduleViewport() {
    if (pendingFrame) return;
    pendingFrame = true;
    window.requestAnimationFrame(() => {
      pendingFrame = false;
      if (fitRequested) {
        fitRequested = false;
        fitPageWidth();
      }
      syncActiveHeading();
    });
  }

  function requestFit() {
    fitRequested = true;
    scheduleViewport();
  }

  function measureDocument() {
    renderedPages = Array.from(pages.querySelectorAll('.docx-wrapper > section.docx'));
    naturalWidth = renderedPages.reduce((width, page) => Math.max(width, page.offsetWidth, page.scrollWidth), 0);
    requestFit();
  }

  function showOutline(open) {
    outline.hidden = !open;
    outlineToggle.setAttribute('aria-expanded', String(open));
    if (open) keepHeadingVisible();
    requestFit();
  }

  function renderOutline(entries) {
    headings = entries.map(({ element, text, level }) => {
      const item = document.createElement('li');
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'word-outline-link';
      button.textContent = text;
      button.style.setProperty('--outline-indent', `${Math.min(level - 1, 5) * 10}px`);
      const heading = { item, button, element };
      button.addEventListener('click', () => {
        selectHeading(heading);
        moveDocumentTo(element);
        if (compact.matches) {
          showOutline(false);
          outlineToggle.focus({ preventScroll: true });
        }
      });
      item.append(button);
      return heading;
    });

    outlineList.replaceChildren(...headings.map(({ item }) => item));
    outlineList.hidden = !entries.length;
    outlineEmpty.hidden = !!entries.length;
    toolbar.hidden = false;
    showOutline(!!entries.length && !compact.matches);
  }

  outlineToggle.addEventListener('click', () => showOutline(outline.hidden));
  viewMode.addEventListener('change', requestFit);
  pages.addEventListener('scroll', scheduleViewport, { passive: true });
  new ResizeObserver(requestFit).observe(pages);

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
      measureDocument();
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
      if (target && pages.contains(target)) {
        moveDocumentTo(target);
        jumpPosition = undefined;
        scheduleViewport();
      }
    } catch {
      // Ignore invalid bookmark references.
    }
  });

  parent.postMessage({ type: 'docx-ready' }, parentOrigin);
})();
