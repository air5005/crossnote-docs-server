import assert from 'node:assert/strict';
import test from 'node:test';
import { createMarkdownEditor } from '../public/markdown-editor.mjs';

test('opens at the start when F2 is pressed before the first preview renders', async () => {
  const source = Object.assign(new EventTarget(), {
    value: '', selectionStart: 0, selectionEnd: 0, scrollTop: 0, setAttribute() {},
    setSelectionRange(start, end) { this.selectionStart = start; this.selectionEnd = end; },
  });
  // Assigning a new textarea value moves the browser's caret to its end.
  let value = '';
  Object.defineProperty(source, 'value', {
    get: () => value,
    set(text) { value = text; this.setSelectionRange(text.length, text.length); },
  });
  const pane = { ownerDocument: { createElement: () => source }, append() {} };
  const editor = createMarkdownEditor({
    pane, frame: {}, name: 'long.md', active: () => false, onChange() {}, onSaved() {},
    request: async () => ({ text: 'first\nsecond\nthird', revision: 'first' }),
  });
  await editor.edit();
  assert.equal(editor.editing, true);
  assert.equal(source.selectionEnd, 0);
});

test('keeps typing during a save and previews the newer draft with the next revision', async () => {
  const textarea = Object.assign(new EventTarget(), { value: '', setAttribute() {}, setSelectionRange() {} });
  const pane = { ownerDocument: { createElement: () => textarea }, append() {} };
  const pending = Promise.withResolvers();
  const requests = [];
  const editor = createMarkdownEditor({
    pane, frame: {}, name: 'note.md', active: () => false, onChange() {}, onSaved() {},
    request(payload) {
      if (!payload) return { text: 'initial', revision: 'first' };
      requests.push(payload);
      if (payload.command === 'previewDraft') return { command: 'updateHtml', markdown: payload.text };
      return requests.length === 1 ? pending.promise : { revision: 'third' };
    },
  });
  function type(text) {
    textarea.value = text;
    textarea.dispatchEvent(new Event('input'));
  }

  await editor.edit();
  type('first edit');
  const saving = editor.save(true);
  type('typed before the save returned');
  pending.resolve({ revision: 'second' });
  await saving;
  assert.equal(editor.editing, true);
  assert.equal(editor.dirty, true);

  await editor.preview();
  assert.equal(editor.previewUpdate.markdown, textarea.value);
  await editor.edit();
  await editor.save();
  assert.deepEqual(requests, [
    { command: 'saveSource', text: 'first edit', revision: 'first' },
    { command: 'previewDraft', text: 'typed before the save returned' },
    { command: 'saveSource', text: 'typed before the save returned', revision: 'second' },
  ]);
  assert.equal(editor.dirty, false);
});
