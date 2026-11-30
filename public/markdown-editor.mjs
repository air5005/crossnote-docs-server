import { captureSourcePosition, restoreSourcePosition } from './markdown-position.mjs';
import { createPreviewPosition } from './markdown-preview-position.mjs';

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
