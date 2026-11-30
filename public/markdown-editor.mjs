const activityLabels = { load: '正在打开源码…', preview: '正在预览…', save: '正在保存…', revert: '正在读取原文件…' };

export function createMarkdownEditor({ pane, frame, name, request, active, onChange, onSaved }) {
  const source = pane.ownerDocument.createElement('textarea');
  source.className = 'markdown-source';
  source.setAttribute('aria-label', name + ' 的 Markdown 源码');
  source.spellcheck = false;
  source.hidden = true;
  pane.append(source);

  let editing = false;
  let activity = '';
  let baseline;
  let revision;
  let draftPreview;
  let saved = false;
  let errorMessage = '';
  const dirty = () => baseline !== undefined && source.value !== baseline;
  source.addEventListener('input', () => {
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

  async function loadDisk() {
    const result = await request();
    const text = result.text.replace(/\r\n?/g, '\n');
    if (source.value !== text) source.value = text;
    baseline = text;
    revision = result.revision;
    draftPreview = undefined;
  }

  function edit() {
    if (editing) return;
    return run('load', async () => {
      if (!dirty()) await loadDisk();
      switchMode(true);
    });
  }

  function preview() {
    if (!editing) return;
    return run('preview', async () => {
      if (dirty() && !draftPreview) draftPreview = await request({ command: 'previewDraft', text: source.value });
      switchMode(false);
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
      if (andPreview && saved) switchMode(false);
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
    edit, preview, save, revert,
  };
}
