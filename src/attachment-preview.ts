import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import mammoth from 'mammoth';
import readXlsxFile, { type Sheet } from 'read-excel-file/universal';
import type { AttachmentPosition } from './attachment-position.js';

export type PreviewType = 'pdf' | 'word' | 'excel' | 'text' | 'image';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function previewType(name: string, mime = ''): PreviewType | undefined {
  const lower = name.toLowerCase();
  if (mime === 'application/pdf' || lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.docx')) return 'word';
  if (lower.endsWith('.xlsx')) return 'excel';
  if (/\.(jpe?g|png|gif|webp|bmp|avif)$/.test(lower)) return 'image';
  if (mime.startsWith('text/plain') || /\.(txt|md|csv|log)$/.test(lower)) return 'text';
}

async function showPdf(target: HTMLElement, bytes: Uint8Array<ArrayBuffer>, firstPage: number) {
  GlobalWorkerOptions.workerSrc = new URL('../pdf.worker.min.mjs', import.meta.url).href;
  const pdf = await getDocument({ data: bytes, useSystemFonts: true, useWasm: false }).promise;
  const pager = element('div');
  pager.className = 'actions attachment-pager';
  const previous = element('button', '上一页');
  const next = element('button', '下一页');
  previous.type = next.type = 'button';
  const pageLabel = element('span');
  pageLabel.setAttribute('role', 'status');
  const canvas = element('canvas');
  canvas.className = 'attachment-pdf';
  canvas.setAttribute('aria-label', 'PDF 页面');
  pager.append(previous, pageLabel, next);
  target.replaceChildren(pager, canvas);
  let pageNumber = 1;
  let loading = false;
  async function show(page: number) {
    if (loading || page < 1 || page > pdf.numPages) return;
    loading = true;
    previous.disabled = next.disabled = true;
    try {
      const pdfPage = await pdf.getPage(page);
      const natural = pdfPage.getViewport({ scale: 1 });
      const width = Math.max(260, target.clientWidth || 560);
      const scale = Math.min(1.6, width / natural.width) * Math.min(2, window.devicePixelRatio || 1);
      const viewport = pdfPage.getViewport({ scale });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await pdfPage.render({ canvas, viewport }).promise;
      pageNumber = page;
      pageLabel.textContent = '第 ' + page + ' / ' + pdf.numPages + ' 页';
    } finally {
      loading = false;
      previous.disabled = pageNumber <= 1;
      next.disabled = pageNumber >= pdf.numPages;
    }
  }
  const move = (step: number) => {
    void show(pageNumber + step).catch(() => { pageLabel.textContent = '该页暂时无法预览。'; });
  };
  previous.onclick = () => move(-1);
  next.onclick = () => move(1);
  try {
    if (firstPage > pdf.numPages) throw new Error('引用页码超出当前 PDF 的页数。');
    await show(firstPage);
  } catch (error) {
    await pdf.loadingTask.destroy();
    throw error;
  }
  window.addEventListener('pagehide', () => { void pdf.loadingTask.destroy(); }, { once: true });
}

const allowedTags = new Set(['P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'STRONG', 'EM', 'S', 'U', 'SUB', 'SUP', 'UL', 'OL',
  'LI', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'BR', 'HR', 'BLOCKQUOTE', 'IMG']);

function safeDocumentNode(input: Node): Node {
  if (input.nodeType === Node.TEXT_NODE) return document.createTextNode(input.textContent ?? '');
  if (!(input instanceof Element)) return document.createDocumentFragment();
  if (input.tagName === 'IMG') {
    const src = input.getAttribute('src') ?? '';
    if (!/^data:image\/(?:png|jpe?g|gif|webp|bmp);base64,[A-Za-z0-9+/=]+$/i.test(src)) return document.createDocumentFragment();
    const picture = element('img');
    picture.src = src;
    picture.alt = input.getAttribute('alt') ?? '';
    return picture;
  }
  const output = allowedTags.has(input.tagName) ? document.createElement(input.tagName.toLowerCase()) : document.createDocumentFragment();
  output.append(...Array.from(input.childNodes, safeDocumentNode));
  return output;
}

async function showWord(target: HTMLElement, bytes: Uint8Array<ArrayBuffer>) {
  const output = await mammoth.convertToHtml({ arrayBuffer: bytes.buffer });
  const template = element('template');
  template.innerHTML = output.value;
  const article = element('div');
  article.className = 'attachment-word';
  article.append(...Array.from(template.content.childNodes, safeDocumentNode));
  if (!article.textContent?.trim() && !article.querySelector('img')) throw new Error('此文档没有可预览的内容。');
  target.replaceChildren(article);
}

function cellText(value: Sheet['data'][number][number] | undefined) {
  return value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '');
}

function grid(sheet: Sheet, location?: number) {
  const start = location === undefined ? 0 : Math.max(0, location - 3);
  const rows = sheet.data.slice(start, start + (location === undefined ? 100 : 40));
  if (!rows.length) return element('p', '该工作表没有内容。');
  const display = element('div');
  display.className = 'attachment-sheet';
  const table = element('table');
  const columns = rows.reduce((max, row) => Math.max(max, row.length), 0);
  for (const [index, cells] of rows.entries()) {
    const row = element('tr');
    if (index + start + 1 === location) {
      row.className = 'attachment-cited-row';
      row.setAttribute('aria-label', '引用原文第 ' + location + ' 行');
    }
    for (let column = 0; column < Math.min(columns, 24); column++) row.append(element('td', cellText(cells[column])));
    table.append(row);
  }
  display.append(table);
  if (start || rows.length < sheet.data.length || columns > 24) {
    display.append(element('p', `显示第 ${start + 1} 至 ${start + rows.length} 行${columns > 24 ? '、前 24 列' : ''}。`));
  }
  return display;
}

async function showExcel(target: HTMLElement, bytes: Uint8Array<ArrayBuffer>, position?: AttachmentPosition) {
  const sheets = await readXlsxFile(bytes);
  if (!sheets.length) throw new Error('没有可预览的工作表。');
  const selection = element('select');
  selection.setAttribute('aria-label', '选择工作表');
  for (const [index, sheet] of sheets.entries()) selection.append(new Option(sheet.sheet, String(index)));
  const initialSheet = position?.sheet === undefined ? 0 : sheets.findIndex((sheet) => sheet.sheet === position.sheet);
  if (initialSheet < 0) throw new Error('引用的工作表在当前附件中不存在。');
  selection.value = String(initialSheet);
  const available = element('div');
  selection.onchange = () => available.replaceChildren(grid(sheets[Number(selection.value)]!));
  const sheet = sheets[initialSheet]!;
  if (position?.row && position.row > sheet.data.length) throw new Error('引用行号超出当前工作表的范围。');
  target.replaceChildren(...(sheets.length > 1 ? [selection] : [element('p', sheet.sheet)]), available);
  available.replaceChildren(grid(sheet, position?.row));
}

export async function showAttachmentPreview(target: HTMLElement, name: string, mime: string, bytes: Uint8Array<ArrayBuffer>, position?: AttachmentPosition) {
  switch (previewType(name, mime)) {
    case 'pdf': await showPdf(target, bytes, position?.page ?? 1); break;
    case 'word': await showWord(target, bytes); break;
    case 'excel': await showExcel(target, bytes, position); break;
    case 'text': target.replaceChildren(element('pre', new TextDecoder().decode(bytes.slice(0, 200_000)))); break;
    case 'image': {
      const img = element('img');
      const url = URL.createObjectURL(new Blob([bytes]));
      img.src = url;
      img.alt = name;
      window.addEventListener('pagehide', () => URL.revokeObjectURL(url), { once: true });
      target.replaceChildren(img);
      break;
    }
    default: throw new Error('该格式可以保存原文件查看。');
  }
}
