// Crossnote also mounts a hidden rendering buffer and a fixed overlay with the
// markdown-preview class. Only this element represents the document being read.
const previewSelector = '.markdown-preview[data-for="preview"]';

function interpolate(preview, scrolling, lineCount, target, fromLine) {
  let previousLine = 0;
  let previousY = 0;
  function between(line, y) {
    if (fromLine) return previousY + (target - previousLine) / (line - previousLine) * (y - previousY);
    return previousLine + (target - previousY) / (y - previousY) * (line - previousLine);
  }
  // Nested blocks can share a line, and imported content can contain out-of-order anchors.
  for (const element of preview.querySelectorAll('[data-source-line]')) {
    const line = Number(element.getAttribute('data-source-line')) - 1;
    if (!Number.isInteger(line) || line <= previousLine || line >= lineCount) continue;
    const rect = element.getBoundingClientRect();
    const y = rect.top + scrolling.scrollTop;
    if ((!rect.width && !rect.height) || y <= previousY) continue;
    if (target <= (fromLine ? line : y)) return between(line, y);
    previousLine = line;
    previousY = y;
  }
  const bottom = Math.max(previousY + 1, preview.getBoundingClientRect().bottom + scrolling.scrollTop);
  target = Math.min(target, fromLine ? lineCount : bottom);
  return between(lineCount, bottom);
}

export function createPreviewPosition(frame) {
  let release;
  let bookmark;

  function capture(lineCount, viewportFraction) {
    const doc = frame.contentDocument;
    const scrolling = doc?.scrollingElement;
    const preview = doc?.querySelector(previewSelector);
    if (!lineCount || !scrolling || !preview?.firstChild || !frame.getClientRects().length) return;
    if (viewportFraction === undefined && scrolling.scrollTop <= 0) return { line: 0, viewportFraction: 0 };
    viewportFraction ??= 0.5;
    const y = scrolling.scrollTop + scrolling.clientHeight * viewportFraction;
    return { line: interpolate(preview, scrolling, lineCount, y, false), viewportFraction };
  }

  function cancel() {
    release?.();
    release = undefined;
    bookmark = undefined;
  }

  function atRestoredPosition() {
    if (!bookmark) return false;
    return bookmark.top === undefined ||
      Math.abs((frame.contentDocument?.scrollingElement?.scrollTop ?? Infinity) - bookmark.top) <= 1;
  }

  function restore(position, lineCount) {
    cancel();
    if (!position || !lineCount) return;
    bookmark = {};
    let detach;
    function watchDocument() {
      detach?.();
      bookmark.top = undefined;
      const doc = frame.contentDocument;
      const win = doc?.defaultView;
      if (!win) return;
      let root;
      let renderFrame = 0;
      let layoutChanged = false;
      let holdUntil = 0;
      const observer = new win.MutationObserver(records => {
        // After publishing its HTML and resetting the class, Crossnote animates its
        // initial cursor for 120 ms. A server-rendered preview can already look ready.
        if (records.some(record => record.type === 'attributes' && record.target === root)) {
          holdUntil = win.performance.now() + 180;
        }
        schedule();
      });
      const resize = win.ResizeObserver && new win.ResizeObserver(schedule);
      const inputs = new win.AbortController();
      function apply() {
        const preview = doc.querySelector(previewSelector);
        if (preview !== root) {
          root = preview;
          observer.disconnect();
          resize?.disconnect();
          if (root) {
            // The class reset signals completion even if the final layout has the same size.
            observer.observe(root, { childList: true, attributes: true, attributeFilter: ['class'] });
            resize?.observe(root);
          } else if (doc.documentElement) {
            observer.observe(doc.documentElement, { childList: true, subtree: true });
          }
        }
        const scrolling = doc.scrollingElement;
        if (!preview?.firstChild || !scrolling?.clientHeight || !frame.getClientRects().length) return;
        const y = interpolate(preview, scrolling, lineCount, position.line, true);
        scrolling.scrollTop = y - scrolling.clientHeight * position.viewportFraction;
        bookmark.top = scrolling.scrollTop;
      }
      function paint(time) {
        renderFrame = 0;
        if (layoutChanged) {
          layoutChanged = false;
          apply();
        } else if (bookmark.top !== undefined && doc.scrollingElement) {
          doc.scrollingElement.scrollTop = bookmark.top;
        }
        if (time < holdUntil) renderFrame = win.requestAnimationFrame(paint);
      }
      function schedule() {
        layoutChanged = true;
        if (!renderFrame) renderFrame = win.requestAnimationFrame(paint);
      }
      function stopFollowing() {
        observer.disconnect();
        resize?.disconnect();
        if (renderFrame) win.cancelAnimationFrame(renderFrame);
        inputs.abort();
      }
      // Stop applying delayed layouts as soon as the user starts navigating the preview.
      for (const type of ['wheel', 'touchstart', 'pointerdown']) {
        win.addEventListener(type, stopFollowing, { capture: true, passive: true, signal: inputs.signal });
      }
      win.addEventListener('keydown', event => {
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' ', 'Tab'].includes(event.key)) stopFollowing();
      }, { capture: true, signal: inputs.signal });
      detach = stopFollowing;
      apply();
    }
    frame.addEventListener('load', watchDocument);
    release = () => { frame.removeEventListener('load', watchDocument); detach?.(); };
    watchDocument();
  }

  return { capture, restore, atRestoredPosition, cancel, dispose: cancel };
}
