import assert from 'node:assert/strict';
import test from 'node:test';
import { createPreviewPosition } from '../public/markdown-preview-position.mjs';

// Node has no browser layout. Give the preview measured coordinates in pixels.
function layout() {
  const scrolling = { scrollTop: 700, clientHeight: 400, scrollHeight: 2000 };
  const rect = top => ({ top: top - scrolling.scrollTop, width: 300, height: 20 });
  let middle = 800;
  const preview = {
    firstChild: {}, getBoundingClientRect: () => ({ ...rect(0), bottom: 2000 - scrolling.scrollTop }),
    querySelectorAll: () => [[1, 80], [11, middle], [11, middle + 20], [31, 1000]].map(([line, y]) => ({
      getAttribute: () => String(line), getBoundingClientRect: () => rect(y),
    })),
  };
  const win = Object.assign(new EventTarget(), { AbortController, performance });
  const doc = { defaultView: win, scrollingElement: scrolling, querySelector: () => preview };
  const frame = Object.assign(new EventTarget(), { contentDocument: doc, getClientRects: () => [{}] });
  let mutated;
  win.MutationObserver = class {
    constructor(callback) { this.callback = callback; }
    observe() { mutated = this.callback; }
    disconnect() { mutated = undefined; }
  };
  let nextFrame;
  win.requestAnimationFrame = callback => { nextFrame = callback; return 1; };
  win.cancelAnimationFrame = () => { nextFrame = undefined; };
  const paint = () => { const callback = nextFrame; nextFrame = undefined; callback?.(performance.now()); };
  return { frame, scrolling, reflow() {
    middle = 600;
    mutated?.([]);
    paint();
  }, nativeFirstRender() {
    mutated?.([{ type: 'attributes', target: preview }]);
    paint();
    scrolling.scrollTop = 0; // Native initial cursor animation runs after DOM replacement.
    paint();
  } };
}

test('maps the middle of a rendered paragraph to a source line and back after a layout change', () => {
  const { frame, scrolling, reflow } = layout();
  const bridge = createPreviewPosition(frame);
  const position = bridge.capture(41);
  assert.deepEqual(position, { line: 20, viewportFraction: 0.5 });
  bridge.restore(position, 41);
  reflow();
  assert.equal(scrolling.scrollTop, 600);
  assert.equal(bridge.atRestoredPosition(), true);
  scrolling.scrollTop = 350;
  assert.equal(bridge.atRestoredPosition(), false);
  bridge.cancel();
});

test('the top of a preview opens the first source line', () => {
  const { frame, scrolling } = layout();
  scrolling.scrollTop = 0;
  assert.deepEqual(createPreviewPosition(frame).capture(41), { line: 0, viewportFraction: 0 });
});

test('holds the requested location through the native first-render scroll animation', () => {
  const { frame, scrolling, nativeFirstRender } = layout();
  const bridge = createPreviewPosition(frame);
  bridge.restore({ line: 20, viewportFraction: 0.5 }, 41);
  nativeFirstRender();
  assert.equal(scrolling.scrollTop, 700);
  assert.equal(bridge.atRestoredPosition(), true);
  bridge.dispose();
});

test('scrolling away gives the reader control of subsequent layout changes', () => {
  const { frame, scrolling, reflow } = layout();
  const bridge = createPreviewPosition(frame);
  bridge.restore({ line: 20, viewportFraction: 0.5 }, 41);
  frame.contentDocument.defaultView.dispatchEvent(new Event('wheel'));
  scrolling.scrollTop = 400;
  reflow();
  assert.equal(scrolling.scrollTop, 400);
  assert.equal(bridge.atRestoredPosition(), false);
  bridge.dispose();
});
