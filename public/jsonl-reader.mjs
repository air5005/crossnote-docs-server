const rangeBytes = 64 * 1024;
const pageBytes = 1024 * 1024;
const pageLines = 100;

function detectEncoding(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return ['utf-16le', 2];
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return ['utf-16be', 2];
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return ['utf-8', bom ? 3 : 0];
}

// Return the byte offset immediately after the next encoded LF.
function nextBreak(bytes, from, encoding) {
  if (encoding === 'utf-8') return bytes.indexOf(10, from) + 1;
  const little = encoding === 'utf-16le';
  for (let i = from; i + 1 < bytes.length; i += 2) {
    if (bytes[i] === (little ? 10 : 0) && bytes[i + 1] === (little ? 0 : 10)) return i + 2;
  }
  return 0;
}

// Leave the last character for the next fragment, including any partial encoding.
function fragmentEnd(bytes, encoding) {
  if (encoding === 'utf-8') {
    let i = bytes.length - 1;
    while ((bytes[i] & 0xc0) === 0x80 && bytes.length - i < 4) i--;
    return i;
  }
  const i = bytes.length - 2;
  const high = i + (encoding === 'utf-16le' ? 1 : 0);
  const lowSurrogate = (bytes[high] & 0xfc) === 0xdc;
  const precededByHighSurrogate = (bytes[high - 2] & 0xfc) === 0xd8;
  return lowSurrogate && precededByHighSurrogate ? i - 2 : i;
}

export async function readJsonlPage(readRange, cursor) {
  const start = cursor?.offset ?? 0;
  const startLine = cursor?.line ?? 1;
  const startsMidLine = cursor?.midLine ?? false;
  let encoding = cursor?.encoding;
  let prefix = 0;
  let total;
  let length = 0;
  let breaks = 0;
  let lastBreak = 0;
  const chunks = [];
  do {
    const offset = start + length;
    const end = Math.min(offset + rangeBytes, total ?? Infinity) - 1;
    const block = await readRange(offset, end);
    if (!Number.isSafeInteger(block.total) || block.total < offset ||
        (total !== undefined && block.total !== total) ||
        block.bytes.length !== Math.min(end + 1, block.total) - offset) {
      throw new Error('文件分段与预期不符，请重新打开预览。');
    }
    total = block.total;
    if (!encoding) [encoding, prefix] = detectEncoding(block.bytes);
    let from = length === 0 ? prefix : 0;
    while (breaks < pageLines && (from = nextBreak(block.bytes, from, encoding)) !== 0) {
      lastBreak = length + from;
      breaks++;
    }
    chunks.push(block.bytes);
    length += block.bytes.length;
  } while (start + length < total && breaks < pageLines && length < pageBytes);

  let bytes = chunks[0];
  if (chunks.length > 1) {
    bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
  }
  const pageFull = breaks === pageLines || start + length < total;
  const endsMidLine = pageFull && breaks === 0;
  let end = length;
  if (pageFull) end = endsMidLine ? fragmentEnd(bytes, encoding) : lastBreak;
  const decoder = new TextDecoder(encoding, { ignoreBOM: true, fatal: encoding === 'utf-8' });
  const source = decoder.decode(bytes.subarray(prefix, end));
  const lines = source.split('\n');
  if (!lines.at(-1)) lines.pop();
  for (let i = 0; i < lines.length; i++) {
    if (!(endsMidLine && i === lines.length - 1) && lines[i].endsWith('\r')) {
      lines[i] = lines[i].slice(0, -1);
    }
  }
  const next = start + end < total
    ? { offset: start + end, encoding, line: startLine + breaks, midLine: endsMidLine }
    : null;
  return { lines, startLine, startsMidLine, endsMidLine, next };
}
