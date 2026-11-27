(() => {
  const headingMarker = 'crossnote-docx-heading-';
  const headingClass = /^crossnote-docx-heading-([1-9])-(\d+)$/;
  const builtInHeading = /^(?:heading|标题|標題|überschrift|berschrift|titre|título|titulo|intestazione|kop|見出し|제목|заголовок)([1-9])$/u;
  const tocStyle = /^(?:toc|tableofcontents|目录|目錄|목차|sommaire|inhaltsverzeichnis)(?:heading|title|标题|標題|[1-9])?$/u;

  function styleToken(name) {
    return typeof name === 'string' ? name.normalize('NFKC').toLowerCase().replace(/[\s_.-]+/gu, '') : '';
  }

  function outlineLevel(raw) {
    // OOXML stores levels 1–9 as 0–8. A value of 9 explicitly makes it body text.
    if (!Number.isInteger(raw) || raw < 0 || raw > 9) return undefined;
    return raw === 9 ? null : raw + 1;
  }

  function markHeadings(document) {
    const styles = new Map((document.stylesPart?.styles ?? [])
      .filter((style) => style.target === 'p' && style.id)
      .map((style) => [style.id, style]));
    const levels = new Map();
    const tablesOfContents = new Set([...styles].filter(([id, style]) =>
      [id, style.name, ...(style.aliases ?? [])].some((name) => tocStyle.test(styleToken(name))))
      .map(([id]) => id));

    function levelForStyle(id) {
      const chain = new Set();
      let level;
      for (let current = id; current && !chain.has(current); current = styles.get(current)?.basedOn) {
        if (levels.has(current)) {
          level = levels.get(current);
          break;
        }
        chain.add(current);
        const style = styles.get(current);
        if (tablesOfContents.has(current) || tocStyle.test(styleToken(current))) {
          level = null;
          break;
        }
        level = outlineLevel(style?.paragraphProps?.outlineLevel);
        if (level !== undefined) break;
        for (const name of [current, style?.name, ...(style?.aliases ?? [])]) {
          const heading = builtInHeading.exec(styleToken(name));
          if (heading) {
            level = Number(heading[1]);
            break;
          }
        }
        if (level !== undefined) break;
      }
      for (const style of chain) levels.set(style, level);
      return level;
    }

    const body = document.documentPart?.body;
    if (!body) return;
    const parents = [body];
    let nextId = 0;
    while (parents.length) {
      const node = parents.pop();
      if (node.type === 'deleted') continue;
      if (node.type === 'paragraph') {
        if (tablesOfContents.has(node.styleName) || tocStyle.test(styleToken(node.styleName))) continue;
        const direct = outlineLevel(node.outlineLevel);
        const level = direct === undefined ? levelForStyle(node.styleName) : direct;
        if (level) {
          // docx-preview copies the model's className onto the rendered paragraph,
          // even if its renderer splits the paragraph across two pages.
          const marker = `${headingMarker}${level}-${++nextId}`;
          node.className = node.className ? `${node.className} ${marker}` : marker;
        }
        continue;
      }
      const children = node.children ?? [];
      for (let index = children.length - 1; index >= 0; index--) parents.push(children[index]);
    }
  }

  function collectHeadings(pages) {
    const headings = new Map();
    for (const element of pages.querySelectorAll(`p[class*="${headingMarker}"]`)) {
      const marker = Array.from(element.classList, (name) => headingClass.exec(name)).find(Boolean);
      if (!marker) continue;
      const text = element.textContent.replace(/\s+/gu, ' ').trim();
      if (!text) continue;
      const [, level, id] = marker;
      const heading = headings.get(id);
      if (heading) {
        heading.text += ` ${text}`;
      } else {
        headings.set(id, { element, text, level: Number(level) });
      }
    }
    return [...headings.values()];
  }

  window.docxOutline = { markHeadings, collectHeadings };
})();
