const maxFile = 64 * 1024 * 1024;
const maxText = 4096;
const invalidText = /[\u0000-\u001f\u007f\ufffd]/u;

function check(ok, message) {
  if (!ok) throw new Error(message);
  return ok;
}

export function withMemory(p, size, action) {
  const ptr = check(p.pdfium._malloc(size), 'PDF 编辑内存不足。');
  try { return action(ptr); }
  finally { p.pdfium._free(ptr); }
}

export function withPage(p, source, pageNumber, action) {
  const bytes = source instanceof Uint8Array ? source : new Uint8Array(source);
  check(bytes.length && bytes.length <= maxFile, 'PDF 正文编辑支持 64 MiB 以内的文件。');
  return withMemory(p, bytes.length, ptr => {
    p.pdfium.HEAPU8.set(bytes, ptr);
    const doc = check(p.FPDF_LoadMemDocument64(ptr, bytes.length, ''), '无法打开 PDF，文件可能受密码保护或已损坏。');
    try {
      check(p.FPDF_GetSecurityHandlerRevision(doc) === -1 && p.FPDF_GetSignatureCount(doc) === 0,
        '带数字签名或加密的 PDF 不支持正文编辑。');
      check(Number.isInteger(pageNumber) && pageNumber >= 1 && pageNumber <= p.FPDF_GetPageCount(doc), 'PDF 页码无效。');
      const page = check(p.FPDF_LoadPage(doc, pageNumber - 1), '无法打开所选页面。');
      try { return action(doc, page); }
      finally { p.FPDF_ClosePage(page); }
    } finally { p.FPDF_CloseDocument(doc); }
  });
}

// Group the PDFium character map once. Generated line separators/spaces can
// belong to adjoining objects and must never become part of the replacement.
function objectTexts(p, page) {
  const textPage = check(p.FPDFText_LoadPage(page), '无法读取页面文字。');
  try {
    const count = p.FPDFText_CountChars(textPage);
    check(count >= 0 && count <= 200_000, '当前页的文字过多，无法编辑。');
    const values = new Map();
    for (let i = 0; i < count; i++) {
      if (p.FPDFText_IsGenerated(textPage, i) === 1) continue;
      const object = p.FPDFText_GetTextObject(textPage, i);
      const current = values.get(object);
      if (!object || current === null) continue;
      const code = p.FPDFText_GetUnicode(textPage, i);
      if (!code || code > 0x10ffff || p.FPDFText_HasUnicodeMapError(textPage, i) === 1 || current?.length >= maxText) {
        values.set(object, null);
      } else {
        values.set(object, (current || '') + String.fromCodePoint(code));
      }
    }
    return values;
  } finally { p.FPDFText_ClosePage(textPage); }
}

function editable(p, object) {
  if (!object || p.FPDFPageObj_GetType(object) !== 1) return false;
  const mode = p.FPDFTextObj_GetTextRenderMode(object);
  return mode >= 0 && mode <= 2; // visible fill / stroke; clipping text can affect later objects.
}

export function listTextObjects(p, bytes, pageNumber) {
  return withPage(p, bytes, pageNumber, (doc, page) => withMemory(p, 16, ptr => {
    const count = p.FPDFPage_CountObjects(page);
    check(count >= 0 && count <= 20_000, '当前页的对象过多，无法编辑。');
    const texts = objectTexts(p, page);
    const objects = [];
    for (let id = 0; id < count; id++) {
      const object = p.FPDFPage_GetObject(page, id);
      const text = texts.get(object);
      if (!text?.trim() || invalidText.test(text) || !editable(p, object)) continue;
      if (!p.FPDFPageObj_GetBounds(object, ptr, ptr + 4, ptr + 8, ptr + 12)) continue;
      const bounds = Array.from(p.pdfium.HEAPF32.subarray(ptr / 4, ptr / 4 + 4));
      if (bounds.every(Number.isFinite) && bounds[2] > bounds[0] && bounds[3] > bounds[1]) objects.push({ id, text, bounds });
    }
    return objects;
  }));
}

export function setText(p, object, text) {
  const size = (text.length + 1) * 2;
  return withMemory(p, size, ptr => {
    p.pdfium.stringToUTF16(text, ptr, size);
    return p.FPDFText_SetText(object, ptr);
  });
}

export function removeObject(p, page, object) {
  check(p.FPDFPage_RemoveObject(page, object), '无法移除所选文字对象。');
  p.FPDFPageObj_Destroy(object);
}

function findEmbeddedFont(p, page, expected, ptr) {
  const checked = new Set();
  for (let i = 0, count = p.FPDFPage_CountObjects(page); i < count; i++) {
    const obj = p.FPDFPage_GetObject(page, i);
    if (p.FPDFPageObj_GetType(obj) !== 1) continue;
    const font = p.FPDFTextObj_GetFont(obj);
    if (!font || checked.has(font)) continue;
    checked.add(font);
    if (p.FPDFFont_GetIsEmbedded(font) !== 1 || p.FPDFFont_GetBaseFontName(font, ptr, 64) !== 14
        || p.pdfium.UTF8ToString(ptr) !== 'CrossnoteSans') continue;
    if (!p.FPDFFont_GetFontData(font, 0, 0, ptr) || p.pdfium.HEAPU32[ptr / 4] !== expected.length) continue;
    const matches = withMemory(p, expected.length, out => {
      if (!p.FPDFFont_GetFontData(font, out, expected.length, ptr)) return false;
      const embedded = p.pdfium.HEAPU8.subarray(out, out + expected.length);
      for (let j = 0; j < expected.length; j++) if (embedded[j] !== expected[j]) return false;
      return true;
    });
    if (matches) return font;
  }
  return 0;
}

export function withFallbackFont(p, doc, bytes, action, editingPage) {
  if (!bytes?.byteLength) throw Object.assign(new Error('需要加载备用中文字体。'), { code: 'PDF_FONT_REQUIRED' });
  const fontBytes = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // A borrowed font remains valid only while its page lives. Create the new
  // text object before closing the source page so PDFium retains the font.
  const existing = withMemory(p, 64, ptr => {
    const local = editingPage && findEmbeddedFont(p, editingPage, fontBytes, ptr);
    if (local) return { value: action(local) };
    const current = editingPage && p.EPDFPage_GetObjectNumber(editingPage);
    for (let i = 0, n = p.FPDF_GetPageCount(doc); i < n; i++) {
      if (current && p.EPDFDoc_GetPageObjectNumberByIndex(doc, i) === current) continue;
      const page = p.FPDF_LoadPage(doc, i);
      if (!page) continue;
      try {
        const font = findEmbeddedFont(p, page, fontBytes, ptr);
        if (font) return { value: action(font) };
      } finally { p.FPDF_ClosePage(page); }
    }
  });
  if (existing) return existing.value;
  const font = withMemory(p, fontBytes.length, ptr => {
    p.pdfium.HEAPU8.set(fontBytes, ptr);
    return check(p.FPDFText_LoadFont(doc, ptr, fontBytes.length, 2, true), '无法加载备用中文字体。');
  });
  try { return action(font); }
  finally { p.FPDFFont_Close(font); }
}

function setFallback(p, doc, page, object, id, text, bytes) {
  const unsupported = '原字体缺少所需字符，无法保留此对象的裁剪、标记或绘制样式。';
  const mode = p.FPDFTextObj_GetTextRenderMode(object);
  check(mode === 0 && p.FPDFPageObj_CountMarks(object) === 0
    && p.FPDFClipPath_CountPaths(p.FPDFPageObj_GetClipPath(object)) <= 0
    && !p.FPDFPageObj_HasTransparency(object), unsupported);
  return withFallbackFont(p, doc, bytes, font => withMemory(p, 24, ptr => {
    check(p.FPDFTextObj_GetFontSize(object, ptr), unsupported);
    const size = p.pdfium.HEAPF32[ptr / 4];
    const next = check(p.FPDFPageObj_CreateTextObj(doc, font, size), '无法创建新的文字对象。');
    let inserted = false;
    try {
      check(p.FPDFPageObj_GetMatrix(object, ptr) && p.FPDFPageObj_SetMatrix(next, ptr), unsupported);
      check(p.FPDFPageObj_GetFillColor(object, ptr, ptr + 4, ptr + 8, ptr + 12), unsupported);
      const rgba = p.pdfium.HEAPU32.slice(ptr / 4, ptr / 4 + 4);
      check(p.FPDFPageObj_SetFillColor(next, ...rgba), unsupported);
      check(setText(p, next, text), '备用字体无法写入这些字符。');
      removeObject(p, page, object);
      inserted = p.FPDFPage_InsertObjectAtIndex(page, next, id);
      check(inserted, '无法在原来的图层位置插入文字。');
      check(objectTexts(p, page).get(next) === text, '备用字体无法完整显示所输入的字符。');
    } finally {
      if (!inserted) p.FPDFPageObj_Destroy(next);
    }
  }), page);
}

export function save(p, doc) {
  const writer = check(p.PDFiumExt_OpenFileWriter(), '无法创建 PDF 输出。');
  try {
    check(p.FPDF_SaveAsCopy(doc, writer, 2), '无法导出编辑后的 PDF。'); // FPDF_NO_INCREMENTAL
    const length = p.PDFiumExt_GetFileWriterSize(writer);
    check(length > 0 && length <= maxFile, '导出文件超出 64 MiB 限制。');
    return withMemory(p, length, ptr => {
      check(p.PDFiumExt_GetFileWriterData(writer, ptr, length) === length, 'PDF 导出数据不完整。');
      return p.pdfium.HEAPU8.slice(ptr, ptr + length);
    });
  } finally { p.PDFiumExt_CloseFileWriter(writer); }
}

export function replaceTextObject(p, bytes, { pageNumber, id, expected, text }, fallbackFontBytes) {
  check(typeof text === 'string' && text.length <= maxText && !invalidText.test(text) && text.isWellFormed(),
    '请输入单行文字，每次最多 4096 个字符。');
  return withPage(p, bytes, pageNumber, (doc, page) => {
    check(Number.isInteger(id) && id >= 0 && id < p.FPDFPage_CountObjects(page), '原文字对象已变化，请重新选择。');
    const object = p.FPDFPage_GetObject(page, id);
    check(editable(p, object) && typeof expected === 'string' && expected.trim()
      && objectTexts(p, page).get(object) === expected, '原文字对象已变化，请重新选择。');
    if (text === '') {
      removeObject(p, page, object);
    } else if (!setText(p, object, text) || objectTexts(p, page).get(object) !== text) {
      setFallback(p, doc, page, object, id, text, fallbackFontBytes);
    }
    check(p.FPDFPage_GenerateContent(page), '无法更新页面内容。');
    return save(p, doc);
  });
}
