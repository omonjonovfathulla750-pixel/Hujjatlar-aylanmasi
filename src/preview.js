// Tashqi kutubxonalarsiz .xlsx, .docx, .pptx, .odt, .ods, .pdf, .rtf, .doc, .xls, .zip fayllarni brauzerda joyida ko'rish uchun o'qish.
import { inflateRawSync, inflateSync } from 'node:zlib';

const MAX_XML_BYTES = 8 * 1024 * 1024;

function readZipCatalog(buf) {
  const entries = [];
  let eocd = -1;
  const minPos = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= minPos; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) return entries;
  const total = buf.readUInt16LE(eocd + 10);
  let pos = buf.readUInt32LE(eocd + 16);
  for (let i = 0; i < total && pos + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    const method = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    entries.push({ name, method, compSize, uncompSize, localOff });
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntries(buf, wantedNames) {
  const out = new Map();
  for (const item of readZipCatalog(buf)) {
    const match = typeof wantedNames === 'function' ? wantedNames(item.name) : wantedNames.has(item.name);
    if (!match || item.uncompSize > MAX_XML_BYTES || item.localOff + 30 > buf.length) continue;
    if (buf.readUInt32LE(item.localOff) !== 0x04034b50) continue;

    const lNameLen = buf.readUInt16LE(item.localOff + 26);
    const lExtraLen = buf.readUInt16LE(item.localOff + 28);
    const dataStart = item.localOff + 30 + lNameLen + lExtraLen;
    if (dataStart + item.compSize > buf.length) continue;

    const slice = buf.subarray(dataStart, dataStart + item.compSize);
    try {
      const raw = item.method === 0 ? slice : (item.method === 8 ? inflateRawSync(slice, { maxOutputLength: MAX_XML_BYTES }) : null);
      if (raw) out.set(item.name, raw.toString('utf8'));
    } catch { /* buzuq yoki juda katta yozuvni tashlab ketamiz */ }
  }
  return out;
}

function xmlUnesc(s) {
  return String(s || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(parseInt(h, 16)))
    .replace(/&amp;/g, '&');
}

function colIndex(ref) {
  const m = /^([A-Z]+)\d+$/i.exec(ref || '');
  if (!m) return -1;
  let idx = 0;
  for (const ch of m[1].toUpperCase()) idx = idx * 26 + (ch.charCodeAt(0) - 64);
  return idx - 1;
}

export function previewXlsx(buf) {
  const entries = readZipEntries(buf, (n) => n === 'xl/sharedStrings.xml' || n === 'xl/workbook.xml' || /^xl\/worksheets\/sheet\d+\.xml$/i.test(n));
  if (!entries.size) return null;

  const shared = [];
  const ssXml = entries.get('xl/sharedStrings.xml');
  if (ssXml) {
    for (const m of ssXml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      const parts = [...m[1].matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => xmlUnesc(x[1]));
      shared.push(parts.join(''));
    }
  }

  const sheetNames = [];
  const wbXml = entries.get('xl/workbook.xml');
  if (wbXml) {
    for (const m of wbXml.matchAll(/<sheet\b[^>]*name="([^"]+)"/g)) sheetNames.push(xmlUnesc(m[1]));
  }

  const sheetKeys = [...entries.keys()].filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
    .sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));

  const sheets = sheetKeys.slice(0, 5).map((key, idx) => {
    const xml = entries.get(key);
    const rows = [];
    for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rows.length >= 200) break;
      const row = [];
      for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cm[1];
        const inner = cm[2];
        const refM = /\br="([A-Z]+\d+)"/i.exec(attrs);
        const typeM = /\bt="([^"]+)"/.exec(attrs);
        const t = typeM ? typeM[1] : '';
        let val = '';
        if (t === 'inlineStr') {
          val = [...inner.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((x) => xmlUnesc(x[1])).join('');
        } else {
          const vm = /<v(?:\s[^>]*)?>([\s\S]*?)<\/v>/.exec(inner);
          if (vm) {
            const raw = xmlUnesc(vm[1]);
            val = t === 's' ? (shared[Number(raw)] ?? '') : raw;
          }
        }
        const ci = refM ? colIndex(refM[1]) : row.length;
        if (ci >= 0 && ci < 50) {
          while (row.length <= ci) row.push('');
          row[ci] = val;
        }
      }
      if (row.some((c) => c !== '')) rows.push(row);
    }
    const maxCols = Math.max(0, ...rows.map((r) => r.length));
    for (const r of rows) while (r.length < maxCols) r.push('');
    return { name: sheetNames[idx] || `Varaq ${idx + 1}`, rows };
  });

  return { kind: 'xlsx', sheets };
}

export function previewDocx(buf) {
  const entries = readZipEntries(buf, new Set(['word/document.xml']));
  const xml = entries.get('word/document.xml');
  if (!xml) return null;

  const paragraphs = [];
  for (const pm of xml.matchAll(/<w:p\b[^>]*>([\s\S]*?)<\/w:p>/g)) {
    const text = [...pm[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => xmlUnesc(m[1])).join('').trim();
    if (text) paragraphs.push(text);
    if (paragraphs.length >= 400) break;
  }

  const tables = [];
  for (const tm of xml.matchAll(/<w:tbl\b[^>]*>([\s\S]*?)<\/w:tbl>/g)) {
    const rows = [];
    for (const trm of tm[1].matchAll(/<w:tr\b[^>]*>([\s\S]*?)<\/w:tr>/g)) {
      const cells = [];
      for (const tcm of trm[1].matchAll(/<w:tc\b[^>]*>([\s\S]*?)<\/w:tc>/g)) {
        const cellText = [...tcm[1].matchAll(/<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>/g)].map((m) => xmlUnesc(m[1])).join(' ').trim();
        cells.push(cellText);
      }
      if (cells.length) rows.push(cells);
      if (rows.length >= 200) break;
    }
    if (rows.length) tables.push(rows);
    if (tables.length >= 10) break;
  }

  return { kind: 'docx', paragraphs, tables };
}

export function previewPptx(buf) {
  const entries = readZipEntries(buf, (n) => /^ppt\/slides\/slide\d+\.xml$/i.test(n));
  if (!entries.size) return null;
  const keys = [...entries.keys()].sort((a, b) => parseInt(a.match(/\d+/)[0], 10) - parseInt(b.match(/\d+/)[0], 10));
  const slides = keys.slice(0, 60).map((k, idx) => {
    const xml = entries.get(k);
    const lines = [];
    for (const pm of xml.matchAll(/<a:p\b[^>]*>([\s\S]*?)<\/a:p>/g)) {
      const t = [...pm[1].matchAll(/<a:t(?:\s[^>]*)?>([\s\S]*?)<\/a:t>/g)].map((m) => xmlUnesc(m[1])).join('').trim();
      if (t) lines.push(t);
    }
    return { num: idx + 1, lines };
  });
  return { kind: 'slides', slides };
}

export function previewOdt(buf) {
  const entries = readZipEntries(buf, new Set(['content.xml']));
  const xml = entries.get('content.xml');
  if (!xml) return null;
  const paragraphs = [];
  for (const pm of xml.matchAll(/<text:(?:p|h)\b[^>]*>([\s\S]*?)<\/text:(?:p|h)>/g)) {
    const text = xmlUnesc(pm[1].replace(/<text:s(?:\s+text:c="(\d+)")?[^>]*\/>/g, (_, n) => ' '.repeat(Number(n || 1))).replace(/<text:tab\/>/g, ' ').replace(/<[^>]+>/g, '')).trim();
    if (text) paragraphs.push(text);
    if (paragraphs.length >= 400) break;
  }
  const tables = [];
  for (const tm of xml.matchAll(/<table:table\b[^>]*>([\s\S]*?)<\/table:table>/g)) {
    const rows = [];
    for (const trm of tm[1].matchAll(/<table:table-row\b[^>]*>([\s\S]*?)<\/table:table-row>/g)) {
      const cells = [];
      for (const tcm of trm[1].matchAll(/<table:table-cell\b[^>]*>([\s\S]*?)<\/table:table-cell>/g)) {
        const cellText = xmlUnesc(tcm[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
        cells.push(cellText);
      }
      if (cells.some(Boolean)) rows.push(cells);
      if (rows.length >= 200) break;
    }
    if (rows.length) tables.push(rows);
    if (tables.length >= 10) break;
  }
  return { kind: 'docx', paragraphs, tables };
}

export function previewOds(buf) {
  const parsed = previewOdt(buf);
  if (!parsed) return null;
  const sheets = parsed.tables.map((rows, i) => ({ name: `Varaq ${i + 1}`, rows }));
  if (!sheets.length && parsed.paragraphs.length) {
    sheets.push({ name: 'Varaq 1', rows: parsed.paragraphs.map((p) => [p]) });
  }
  return { kind: 'xlsx', sheets };
}

function decodeCp1251Byte(b) {
  if (b < 0x80) return String.fromCharCode(b);
  if (b === 0xA8) return 'Ё';
  if (b === 0xB8) return 'ё';
  if (b >= 0xC0 && b <= 0xFF) return String.fromCharCode(0x0410 + (b - 0xC0));
  return String.fromCharCode(b);
}

export function previewRtf(buf) {
  const src = buf.toString('latin1');
  if (!src.startsWith('{\\rtf')) return null;
  const skipGroups = new Set(['fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'header', 'footer', 'headerl', 'headerr', 'headerf', 'footerl', 'footerr', 'footerf', 'listtable', 'listoverridetable', 'rsidtbl', 'generator']);
  let out = '';
  const stack = [];
  let uc = 1;
  let ignoreDepth = 0;
  for (let i = 0; i < src.length && out.length < 150_000; i += 1) {
    const ch = src[i];
    if (ch === '{') {
      stack.push(uc);
      if (src.slice(i + 1, i + 40).match(/^\\\*?\\([a-z]+)/i)) {
        const grp = RegExp.$1.toLowerCase();
        if (src[i + 1] === '\\' && src[i + 2] === '*') ignoreDepth += 1;
        else if (skipGroups.has(grp)) ignoreDepth += 1;
        else if (ignoreDepth > 0) ignoreDepth += 1;
      } else if (ignoreDepth > 0) {
        ignoreDepth += 1;
      }
    } else if (ch === '}') {
      if (stack.length) uc = stack.pop();
      if (ignoreDepth > 0) ignoreDepth -= 1;
    } else if (ignoreDepth > 0) {
      continue;
    } else if (ch === '\\') {
      const nxt = src[i + 1];
      if (!nxt) break;
      if (nxt === '\\' || nxt === '{' || nxt === '}') { out += nxt; i += 1; continue; }
      if (nxt === "'" && /^[0-9a-f]{2}$/i.test(src.slice(i + 2, i + 4))) {
        out += decodeCp1251Byte(parseInt(src.slice(i + 2, i + 4), 16));
        i += 3;
        continue;
      }
      const m = /^([a-z]+)(-?\d+)? ?/i.exec(src.slice(i + 1, i + 32));
      if (m) {
        const word = m[1].toLowerCase();
        const arg = m[2] !== undefined ? Number(m[2]) : null;
        i += m[0].length;
        if (word === 'par' || word === 'line') out += '\n';
        else if (word === 'tab') out += '\t';
        else if (word === 'uc' && arg !== null) uc = Math.max(0, arg);
        else if (word === 'u' && arg !== null) {
          out += String.fromCodePoint(arg < 0 ? arg + 65536 : arg);
          // \uN dan keyingi uc ta fallback belgini o'tkazamiz
          let skip = uc;
          while (skip > 0 && i + 1 < src.length && src[i + 1] !== '{' && src[i + 1] !== '}') {
            if (src[i + 1] === '\\' && src[i + 2] === "'") { i += 4; } else { i += 1; }
            skip -= 1;
          }
        }
      } else {
        i += 1;
      }
    } else if (ch !== '\r' && ch !== '\n') {
      out += ch;
    }
  }
  return { kind: 'text', text: out.replace(/\n{3,}/g, '\n\n').trim() };
}

function unescapePdfLiteral(s) {
  let out = '';
  for (let i = 0; i < s.length; i += 1) {
    if (s[i] === '\\' && i + 1 < s.length) {
      const n = s[i + 1];
      if (n === 'n') { out += '\n'; i += 1; }
      else if (n === 'r') { i += 1; }
      else if (n === 't') { out += '\t'; i += 1; }
      else if (/[0-7]/.test(n)) {
        const oct = /^[0-7]{1,3}/.exec(s.slice(i + 1))[0];
        out += decodeCp1251Byte(parseInt(oct, 8));
        i += oct.length;
      } else { out += n; i += 1; }
    } else {
      out += decodeCp1251Byte(s.charCodeAt(i) & 0xff);
    }
  }
  return out;
}

function decodePdfTextBlock(contentStr) {
  const lines = [];
  for (const bt of contentStr.matchAll(/\bBT\b([\s\S]*?)\bET\b/g)) {
    const segs = [];
    for (const op of bt[1].matchAll(/\((?:\\.|[^\\()])*\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g)) {
      if (op[1] !== undefined) {
        const parts = [...op[1].matchAll(/\(((?:\\.|[^\\()])*)\)/g)].map((m) => unescapePdfLiteral(m[1]));
        if (parts.length) segs.push(parts.join(''));
      } else {
        const lit = op[0].replace(/\)\s*Tj$/, '').slice(1);
        segs.push(unescapePdfLiteral(lit));
      }
    }
    const text = segs.join(' ').replace(/\s+/g, ' ').trim();
    if (text) lines.push(text);
  }
  return lines.join('\n');
}

export function previewPdf(buf) {
  const raw = buf.toString('latin1');
  if (!raw.startsWith('%PDF')) return null;
  const pageMatches = raw.match(/\/Type\s*\/Page\b(?!s)/g);
  const pages = [];
  for (const sm of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\n?endstream/g)) {
    const startIdx = sm.index + sm[0].indexOf(sm[1]);
    const endIdx = startIdx + sm[1].length;
    const chunk = buf.subarray(startIdx, endIdx);
    let textChunk = '';
    try {
      textChunk = inflateSync(chunk, { maxOutputLength: MAX_XML_BYTES }).toString('latin1');
    } catch {
      try {
        textChunk = inflateRawSync(chunk, { maxOutputLength: MAX_XML_BYTES }).toString('latin1');
      } catch {
        textChunk = chunk.toString('latin1');
      }
    }
    if (textChunk.includes('BT') && (textChunk.includes('Tj') || textChunk.includes('TJ'))) {
      const extracted = decodePdfTextBlock(textChunk);
      if (extracted) pages.push(extracted);
    }
    if (pages.length >= 60) break;
  }
  return {
    kind: 'pdf',
    page_count: pageMatches ? Math.max(pageMatches.length, pages.length) : pages.length,
    pages,
  };
}

export function previewLegacyOffice(buf) {
  const chunks = [];
  // UTF-16LE matn qismlarini ajratamiz (.doc / .xls binary oqimlaridan)
  let cur = '';
  for (let i = 0; i + 1 < buf.length && chunks.length < 400; i += 2) {
    const code = buf.readUInt16LE(i);
    if ((code >= 0x20 && code <= 0x7e) || (code >= 0x0400 && code <= 0x04ff) || code === 0x02bb || code === 0x02bc || code === 0x0d || code === 0x0a) {
      cur += code === 0x0d ? '\n' : String.fromCharCode(code);
    } else {
      if (cur.trim().length >= 4 && /[A-Za-zА-Яа-яЎўҚқҒғҲҳ0-9]{3}/.test(cur)) chunks.push(cur.trim());
      cur = '';
    }
  }
  if (cur.trim().length >= 4) chunks.push(cur.trim());
  const text = chunks.filter((c) => !/^(Root Entry|WordDocument|Workbook|SummaryInformation|DocumentSummaryInformation|Times New Roman|Calibri|Cambria|Normal|Default Paragraph Font|Table Normal)$/i.test(c)).join('\n');
  return text ? { kind: 'text', text: text.slice(0, 100_000) } : null;
}

export function previewZipList(buf) {
  const catalog = readZipCatalog(buf);
  if (!catalog.length) return null;
  return {
    kind: 'archive',
    entries: catalog.slice(0, 200).map((e) => ({ name: e.name, size: e.uncompSize })),
  };
}
