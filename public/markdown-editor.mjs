const activityLabels = { load: '正在打开源码…', preview: '正在预览…', save: '正在保存…', revert: '正在读取原文件…' };

export function createMarkdownEditor({ pane, frame, name, request, active, onChange, onSaved }) {
  const source = pane.ownerDocument.createElement('textarea');
  source.className = 'markdown-source';
  source.setAttribute('aria-label', name + ' 的 Markdown 源码');
  source.spellcheck = false;
  source.hidden = true;
  pane.append(source);
  const previewPosition = createPreviewPosition(frame);

  let editing = false;
  let activity = '';
  let baseline;
  let revision;
  let draftPreview;
  let saved = false;
  let errorMessage = '';
  let lineCount;
  let lastSourceView;
  let entryView;
  let entryAnchor;
  const dirty = () => baseline !== undefined && source.value !== baseline;
  source.addEventListener('input', () => {
    lineCount = undefined;
    entryView = undefined;
    draftPreview = undefined;
    saved = false;
    onChange();
  });

  async function run(action, operation) {
    if (activity) return;
    errorMessage = '';
    activity = action;
    source.readOnly = action !== 'save';
    onChange();
    try {
      await operation();
    } catch (error) {
      if (error.name !== 'AbortError') errorMessage = error.message;
    } finally {
      activity = '';
      source.readOnly = false;
      onChange();
    }
  }

  function switchMode(edit) {
    editing = edit;
    source.hidden = !edit;
    frame.hidden = edit;
    onChange();
    if (active()) (edit ? source : frame).focus({ preventScroll: true });
  }

  function documentLines() {
    if (lineCount === undefined) {
      const text = source.value;
      lineCount = 1;
      for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) lineCount++;
    }
    return lineCount;
  }

  function sourceView() {
    return {
      top: source.scrollTop, left: source.scrollLeft, width: source.clientWidth, height: source.clientHeight,
      start: source.selectionStart, end: source.selectionEnd, direction: source.selectionDirection,
    };
  }

  function showSource() {
    const reuse = lastSourceView && previewPosition.atRestoredPosition();
    const anchor = reuse ? lastSourceView.anchor : previewPosition.capture(documentLines());
    previewPosition.cancel();
    switchMode(true);
    if (reuse && source.clientWidth === lastSourceView.width && source.clientHeight === lastSourceView.height) {
      source.scrollTop = lastSourceView.top;
      source.scrollLeft = lastSourceView.left;
    } else if (anchor) {
      restoreSourcePosition(source, anchor);
      if (reuse) source.setSelectionRange(lastSourceView.start, lastSourceView.end, lastSourceView.direction);
    } else if (!lastSourceView) {
      source.setSelectionRange(0, 0);
      source.scrollTop = 0;
    }
    entryAnchor = anchor;
    entryView = sourceView();
  }

  function showPreview() {
    const view = sourceView();
    // A round trip without navigation should keep even a selection inside a wrapped line.
    const stayed = entryAnchor && entryView && Object.keys(view).every(key => view[key] === entryView[key]);
    const anchor = stayed ? entryAnchor : captureSourcePosition(source);
    lastSourceView = { ...view, anchor };
    switchMode(false);
    if (anchor) previewPosition.restore(anchor, documentLines());
  }

  async function loadDisk() {
    const result = await request();
    const text = result.text.replace(/\r\n?/g, '\n');
    if (source.value !== text) {
      source.value = text;
      lineCount = undefined;
      lastSourceView = undefined;
      entryView = undefined;
    }
    baseline = text;
    revision = result.revision;
    draftPreview = undefined;
  }

  function edit() {
    if (editing) return;
    return run('load', async () => {
      if (!dirty()) await loadDisk();
      showSource();
    });
  }

  function preview() {
    if (!editing) return;
    return run('preview', async () => {
      if (dirty() && !draftPreview) draftPreview = await request({ command: 'previewDraft', text: source.value });
      showPreview();
    });
  }

  function save(andPreview = false) {
    if (!dirty()) return andPreview ? preview() : undefined;
    return run('save', async () => {
      const text = source.value;
      const result = await request({ command: 'saveSource', text, revision });
      baseline = text;
      revision = result.revision;
      saved = !dirty();
      onSaved(text);
      if (andPreview && saved && editing) showPreview();
    });
  }

  function revert() {
    if (activity || !dirty() || !window.confirm('放弃本标签页的修改，并重新读取磁盘上的文件？')) return;
    return run('revert', async () => {
      await loadDisk();
      saved = false;
      onSaved(baseline);
      switchMode(editing);
    });
  }

  return {
    get editing() { return editing; },
    get busy() { return activityLabels[activity] ?? ''; },
    get saving() { return activity === 'save'; },
    get error() { return errorMessage; },
    get dirty() { return dirty(); },
    get saved() { return saved; },
    get previewUpdate() { return !editing && dirty() ? draftPreview : undefined; },
    edit, preview, save, revert, dispose: () => previewPosition.dispose(),
  };
}

// Upper bound is exclusive. Returning it also handles a target beyond the last item.
function lowerBound(limit, matches) {
  let low = 0;
  let high = limit;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (matches(mid)) high = mid;
    else low = mid + 1;
  }
  return low;
}

function withSourceLayout(source, visit) {
  if (!source.clientHeight || !source.clientWidth) return;
  const doc = source.ownerDocument;
  const css = doc.defaultView.getComputedStyle(source);
  const text = source.value;
  const starts = [0];
  for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) starts.push(i + 1);
  const lineOf = (offset) => lowerBound(starts.length, (i) => starts[i] > offset) - 1;
  const endOf = (line) => (starts[line + 1] ?? text.length + 1) - 1;
  const lineHeight = parseFloat(css.lineHeight);
  const padding = parseFloat(css.paddingTop);
  const firstY = padding + lineHeight / 2;
  const heightWithoutWrap = padding + starts.length * lineHeight + parseFloat(css.paddingBottom);
  if (Math.abs(source.scrollHeight - heightWithoutWrap) <= 1) {
    return visit({ starts, lineOf, endOf, y: (offset) => firstY + lineOf(offset) * lineHeight });
  }

  // Native textareas don't expose glyph rectangles. Measure ranges in one text node
  // at the actual writing width, including the effects of tabs, CJK and soft wraps.
  const mirror = doc.createElement('div');
  const width = source.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight);
  Object.assign(mirror.style, {
    position: 'fixed', top: '0', left: '0', visibility: 'hidden', pointerEvents: 'none',
    width: width + 'px', padding: '0', border: '0', margin: '0', boxSizing: 'content-box',
    font: css.font, lineHeight: css.lineHeight, whiteSpace: css.whiteSpace,
    overflowWrap: css.overflowWrap, wordBreak: css.wordBreak, tabSize: css.tabSize,
    letterSpacing: css.letterSpacing, wordSpacing: css.wordSpacing, direction: css.direction,
  });
  const node = doc.createTextNode(text + '\u200b'); // Give EOF and a trailing blank line a box.
  mirror.append(node);
  doc.body.append(mirror);
  try {
    const range = doc.createRange();
    const top = (offset) => {
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      return range.getBoundingClientRect().top;
    };
    const origin = top(0);
    return visit({ starts, lineOf, endOf, y: (offset) => top(offset) - origin + firstY });
  } finally {
    mirror.remove();
  }
}

export function captureSourcePosition(source) {
  return withSourceLayout(source, ({ starts, lineOf, endOf, y }) => {
    let offset = source.selectionDirection === 'backward' ? source.selectionStart : source.selectionEnd;
    let viewY = y(offset) - source.scrollTop;
    if (viewY < 0 || viewY > source.clientHeight) {
      const target = source.scrollTop + source.clientHeight / 3;
      offset = lowerBound(source.value.length, (i) => y(i) >= target);
      viewY = y(offset) - source.scrollTop;
    }
    const line = lineOf(offset);
    const start = starts[line];
    const end = endOf(line);
    const fraction = y(end) > y(start) ? (offset - start) / (end - start + 1) : 0;
    return { line: line + fraction, viewportFraction: Math.max(0, Math.min(1, viewY / source.clientHeight)) };
  });
}

export function restoreSourcePosition(source, position) {
  if (!Number.isFinite(position?.line) || !Number.isFinite(position.viewportFraction)) return;
  return withSourceLayout(source, ({ starts, endOf, y }) => {
    const line = Math.max(0, Math.min(starts.length - 1, Math.floor(position.line)));
    const start = starts[line];
    const end = endOf(line);
    const fraction = Math.max(0, Math.min(1, position.line - line));
    const offset = start + Math.min(end - start, Math.round(fraction * (end - start + 1)));
    source.setSelectionRange(offset, offset);
    source.scrollTop = y(offset) - Math.max(0, Math.min(1, position.viewportFraction)) * source.clientHeight;
  });
}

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
