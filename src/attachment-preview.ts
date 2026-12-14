import { cellText, columnLimit, columnName, rowLimit, sheetWidth } from './attachment-sheet.js';
import { openSlides } from './attachment-slides.js';
import { getDocument, GlobalWorkerOptions } from 'pdfjs-dist';
import mammoth from 'mammoth';
import readXlsxFile, { type Sheet } from 'read-excel-file/universal';
import type { AttachmentPosition } from './attachment-position.js';

export type PreviewType = 'pdf' | 'word' | 'slides' | 'excel' | 'text' | 'image';

function element<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

export function previewType(name: string, mime = ''): PreviewType | undefined {
  const lower = name.toLowerCase();
  if (mime === 'application/pdf' || lower.endsWith('.pdf')) return 'pdf';
  if (lower.endsWith('.docx')) return 'word';
  if (lower.endsWith('.pptx')) return 'slides';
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

function pager(previous: string, next: string, move: (step: number) => void) {
  const controls = element('div');
  controls.className = 'actions attachment-pager';
  const back = element('button', previous);
  const forward = element('button', next);
  back.type = forward.type = 'button';
  back.onclick = () => move(-1);
  forward.onclick = () => move(1);
  const label = element('span');
  label.setAttribute('role', 'status');
  controls.append(back, label, forward);
  return { controls, update(value: string, first: boolean, last: boolean) {
    label.textContent = value;
    back.disabled = first;
    forward.disabled = last;
    back.hidden = forward.hidden = first && last;
  } };
}

function showSlides(target: HTMLElement, bytes: Uint8Array, page: number) {
  const slides = openSlides(bytes);
  const body = element('div');
  body.className = 'attachment-slides';
  const nav = pager('上一页', '下一页', step => show(page + step));
  function show(index: number) {
    try {
      const slide = slides.read(index);
      body.replaceChildren(element('p', slide.message), element('pre', slide.text));
    } catch (error) {
      if (!body.isConnected) throw error;
      body.replaceChildren(element('p', error instanceof Error ? error.message : '此页无法读取。'));
    }
    page = index;
    nav.update('第 ' + page + ' / ' + slides.pages + ' 页 · 正文', page === 1, page === slides.pages);
  }
  show(page);
  target.replaceChildren(nav.controls, body);
}

function grid(sheet: Sheet, position?: AttachmentPosition) {
  const width = sheetWidth(sheet);
  const height = sheet.data.length;
  if ((position?.row ?? 0) > height || (position?.column ?? 0) > width) throw new Error('引用超出当前工作表范围。');
  if (!height || !width) return element('p', '该工作表没有内容。');
  let top = Math.floor(((position?.row ?? 1) - 1) / rowLimit) * rowLimit;
  let left = Math.floor(((position?.column ?? 1) - 1) / columnLimit) * columnLimit;
  const panel = element('div');
  const display = element('div');
  display.className = 'attachment-sheet';
  const rows = pager('上一组行', '下一组行', step => { top += step * rowLimit; show(); });
  const columns = pager('上一组列', '下一组列', step => { left += step * columnLimit; show(); });
  panel.append(rows.controls, columns.controls, display);
  function show() {
    const end = Math.min(height, top + rowLimit);
    const right = Math.min(width, left + columnLimit);
    rows.update('第 ' + (top + 1) + '–' + end + ' 行 / 共 ' + height + ' 行', !top, end === height);
    columns.update(columnName(left + 1) + '–' + columnName(right) + ' 列 / 共 ' + width + ' 列', !left, right === width);
    const table = element('table');
    const header = table.createTHead().insertRow();
    header.append(element('th', '行'));
    for (let c = left; c < right; c++) header.append(element('th', columnName(c + 1)));
    const body = table.createTBody();
    let cited: HTMLElement | undefined;
    for (let r = top; r < end; r++) {
      const row = body.insertRow();
      row.append(element('th', String(r + 1)));
      if (position?.row === r + 1) {
        row.className = 'attachment-cited-row';
        row.setAttribute('aria-label', '引用原文第 ' + position.row + ' 行');
        cited = row;
      }
      for (let c = left; c < right; c++) {
        const cell = element('td', cellText(sheet.data[r]![c]));
        if (position?.row === r + 1 && position.column === c + 1) {
          cell.className = 'attachment-cited-cell';
          cited = cell;
        }
        row.append(cell);
      }
    }
    display.replaceChildren(table);
    display.scrollTop = display.scrollLeft = 0;
    if (cited) requestAnimationFrame(() => {
      if (!cited?.isConnected) return;
      const rect = cited.getBoundingClientRect();
      const parent = display.getBoundingClientRect();
      display.scrollTop = rect.top - parent.top - display.clientHeight / 3;
      display.scrollLeft = rect.left - parent.left - display.clientWidth / 3;
    });
  }
  show();
  return panel;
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
  target.replaceChildren(...(sheets.length > 1 ? [selection] : [element('p', sheet.sheet)]), available);
  available.replaceChildren(grid(sheet, position));
}

export async function showAttachmentPreview(target: HTMLElement, name: string, mime: string, bytes: Uint8Array<ArrayBuffer>, position?: AttachmentPosition) {
  switch (previewType(name, mime)) {
    case 'pdf': await showPdf(target, bytes, position?.page ?? 1); break;
    case 'word': await showWord(target, bytes); break;
    case 'slides': showSlides(target, bytes, position?.page ?? 1); break;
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
