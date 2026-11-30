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
