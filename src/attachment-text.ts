import { extname } from 'node:path';
import mammoth from 'mammoth';
import readXlsxFile from 'read-excel-file/universal';
import { getDocumentProxy } from 'unpdf';

const outputLimit = 16_000;

function splitText(text: string, part: number) {
  const total = Math.max(1, Math.ceil(text.length / outputLimit));
  if (part > total) throw new Error('这份附件没有这一段内容。');
  return { text: text.slice((part - 1) * outputLimit, part * outputLimit), part, parts: total };
}

export async function readAttachmentText(name: string, mime: string, bytes: Buffer, options: {
  page?: number;
  sheet?: string;
  part?: number;
}) {
  const extension = extname(name).toLowerCase();
  const part = options.part ?? 1;
  if (!Number.isSafeInteger(part) || part < 1) throw new Error('段号必须是正整数。');
  if (extension === '.pdf' || mime === 'application/pdf') {
    const page = options.page ?? 1;
    if (!Number.isSafeInteger(page) || page < 1) throw new Error('页码必须是正整数。');
    const pdf = await getDocumentProxy(Uint8Array.from(bytes), { maxImageSize: 16_777_216, useWasm: false });
    try {
      if (page > pdf.numPages) throw new Error('页码超出 PDF 范围。');
      const pdfPage = await pdf.getPage(page);
      const content = await pdfPage.getTextContent();
      const text = content.items.map((item) => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('').trim();
      return { ...splitText(text, part), page, pages: pdf.numPages,
        ...(text ? {} : { message: '这一页没有可提取的文字，可能是扫描页。请打开原附件查看。' }) };
    } finally { await pdf.loadingTask.destroy(); }
  }
  if (extension === '.docx') {
    const content = await mammoth.extractRawText({ buffer: bytes });
    return splitText(content.value.trim(), part);
  }
  if (extension === '.xlsx') {
    const sheets = await readXlsxFile(bytes);
    const sheet = options.sheet ? sheets.find((entry) => entry.sheet === options.sheet) : sheets[0];
    if (!sheet) throw new Error('找不到可读取的工作表。');
    const first = (part - 1) * 40 + 1;
    if (first > Math.max(1, sheet.data.length)) throw new Error('该工作表没有这一段内容。');
    const last = Math.min(sheet.data.length, first + 39);
    const rows = sheet.data.slice(first - 1, last);
    const columns = Math.min(24, rows.reduce((max, row) => Math.max(max, row.length), 0));
    const lines = rows.map((row, index) => [index + first, ...row.slice(0, columns).map((value) =>
      (value instanceof Date ? value.toISOString() : String(value ?? '')).replace(/[\t\r\n]+/g, ' ').slice(0, 200))].join('\t'));
    return { text: lines.join('\n').slice(0, outputLimit), sheet: sheet.sheet, sheets: sheets.map((entry) => entry.sheet),
      firstRow: first, lastRow: last, more: last < sheet.data.length, columns, limitedColumns: rows.some((row) => row.length > 24) };
  }
  if (mime.startsWith('text/plain') || ['.txt', '.md', '.csv', '.log'].includes(extension)) {
    return splitText(bytes.toString('utf8'), part);
  }
  throw new Error('此格式暂无可供 Agent 引用的正文。请在附件页预览或保存原文件。');
}
