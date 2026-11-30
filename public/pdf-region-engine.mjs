import { withPage, withMemory, withFallbackFont, removeObject, save, setText } from './pdf-body-engine.mjs';

function boundsOf(p, object, ptr) {
  if (!p.FPDFPageObj_GetBounds(object, ptr, ptr + 4, ptr + 8, ptr + 12)) return;
  const box = Array.from(p.pdfium.HEAPF32.subarray(ptr / 4, ptr / 4 + 4));
  if (box.every(Number.isFinite) && box[2] > box[0] && box[3] > box[1]) return box;
}

function selectedObjects(p, page, [left, bottom, right, top], ptr) {
  const count = p.FPDFPage_CountObjects(page);
  if (count < 0 || count > 20_000) throw new Error('当前页的对象过多，无法框选编辑。');
  const selected = [];
  for (let index = 0; index < count; index++) {
    const object = p.FPDFPage_GetObject(page, index);
    const type = p.FPDFPageObj_GetType(object);
    // Outlined characters are painted paths. Never remove an enclosing image,
    // Form XObject or background that just happens to intersect the selection.
    if (type !== 1 && type !== 2) continue;
    if (type === 1 && ![0, 1, 2].includes(p.FPDFTextObj_GetTextRenderMode(object))) continue;
    const box = boundsOf(p, object, ptr);
    if (box && box[0] >= left && box[1] >= bottom && box[2] <= right && box[3] <= top) {
      selected.push({ object, index, box });
    }
  }
  if (!selected.length) throw new Error('选区内没有完整的文字或字形轮廓。请框住整行文字。扫描图片暂不支持替换。');
  return selected;
}

// Express PDF coordinates along the displayed line and its upward normal.
function lineBox([x0, y0, x1, y1], rotation) {
  switch (rotation) {
    case 90: return [y0, -x1, y1, -x0];
    case 180: return [-x1, -y1, -x0, -y0];
    case 270: return [-y1, x0, -y0, x1];
    default: return [x0, y0, x1, y1];
  }
}

function addLine(p, doc, page, selected, selection, rotation, text, font, color, ptr) {
  const object = p.FPDFPageObj_CreateTextObj(doc, font, 16);
  if (!object) throw new Error('无法创建替换文字。');
  let inserted = false;
  try {
    if (!setText(p, object, text) || !p.FPDFPageObj_SetFillColor(object, ...color)) throw new Error('替换文字写入失败。');
    const glyph = boundsOf(p, object, ptr);
    if (!glyph) throw new Error('替换文字没有可见字形。');
    const boxes = selected.map(item => lineBox(item.box, rotation));
    const left = Math.min(...boxes.map(b => b[0]));
    const bottom = Math.min(...boxes.map(b => b[1]));
    const top = Math.max(...boxes.map(b => b[3]));
    const right = lineBox(selection, rotation)[2];
    const scale = Math.min((right - left) / (glyph[2] - glyph[0]), (top - bottom) / (glyph[3] - glyph[1]));
    const [a, b] = { 0: [1, 0], 90: [0, 1], 180: [-1, 0], 270: [0, -1] }[rotation];
    const u = left - scale * glyph[0];
    const v = bottom + (top - bottom - scale * (glyph[3] - glyph[1])) / 2 - scale * glyph[1];
    p.FPDFPageObj_Transform(object, a * scale, b * scale, -b * scale, a * scale, a * u - b * v, b * u + a * v);
    for (const item of selected) removeObject(p, page, item.object);
    inserted = p.FPDFPage_InsertObjectAtIndex(page, object, selected[0].index);
    if (!inserted) throw new Error('无法在选区的原图层插入文字。');
    const textPage = p.FPDFText_LoadPage(page);
    if (!textPage) throw new Error('无法校验替换文字。');
    try {
      const size = p.FPDFTextObj_GetText(object, textPage, 0, 0);
      const actual = size && withMemory(p, size, out => {
        p.FPDFTextObj_GetText(object, textPage, out, size);
        return p.pdfium.UTF16ToString(out);
      });
      if (actual !== text) throw new Error('所选字体无法完整写入这些字符。');
    } finally { p.FPDFText_ClosePage(textPage); }
  } finally {
    if (!inserted) p.FPDFPageObj_Destroy(object);
  }
}

export function replaceTextRegion(p, bytes, { pageNumber, bounds, text, rotation }, fontBytes) {
  if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every(Number.isFinite)
      || bounds[0] >= bounds[2] || bounds[1] >= bounds[3] || ![0, 90, 180, 270].includes(rotation)) {
    throw new Error('请重新框选要修改的文字。');
  }
  if (typeof text !== 'string' || [...text].length > 2000 || !text.isWellFormed()
      || /[\u0000-\u001f\u007f\ufffd]/u.test(text) || (text && !text.trim())) throw new Error('请输入 2000 字以内的单行文字，或清空以删除。');
  return withPage(p, bytes, pageNumber, (doc, page) => withMemory(p, 16, ptr => {
    const selected = selectedObjects(p, page, bounds, ptr);
    const color = p.FPDFPageObj_GetFillColor(selected[0].object, ptr, ptr + 4, ptr + 8, ptr + 12)
      ? p.pdfium.HEAPU32.slice(ptr / 4, ptr / 4 + 4) : [0, 0, 0, 255];
    if (text) withFallbackFont(p, doc, fontBytes, font => addLine(p, doc, page, selected, bounds, rotation, text, font, color, ptr), page);
    else for (const item of selected) removeObject(p, page, item.object);
    if (!p.FPDFPage_GenerateContent(page)) throw new Error('无法保存本页正文。');
    return save(p, doc);
  }));
}
