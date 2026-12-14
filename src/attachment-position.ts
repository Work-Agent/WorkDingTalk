export const attachmentPrefix = 'dingtalk-oa:attachment:';
const attachmentView = '?attachment=';

export type AttachmentPosition = {
  attachment: string;
  page?: number;
  sheet?: string;
  row?: number;
  column?: number;
  evidence?: string;
};

export function attachmentPosition(position: AttachmentPosition): string {
  const query = new URLSearchParams();
  if (position.page) query.set('page', String(position.page));
  if (position.sheet) query.set('sheet', position.sheet);
  if (position.row) query.set('row', String(position.row));
  if (position.column) query.set('column', String(position.column));
  if (position.evidence) query.set('evidence', position.evidence);
  return query.size ? `${position.attachment}?${query}` : position.attachment;
}

export function parseAttachmentPosition(locator: string | null): AttachmentPosition | undefined {
  if (!locator?.startsWith(attachmentPrefix)) return;
  const index = locator.indexOf('?');
  const attachment = index < 0 ? locator : locator.slice(0, index);
  const query = new URLSearchParams(index < 0 ? '' : locator.slice(index + 1));
  const number = (key: string) => {
    const value = Number(query.get(key));
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  };
  return { attachment, page: number('page'), sheet: query.get('sheet') ?? undefined,
    row: number('row'), ...(number('column') ? { column: number('column') } : {}), evidence: query.get('evidence') ?? undefined };
}

export function attachmentViewRef(ref: string, locator: string): string {
  return ref + attachmentView + encodeURIComponent(locator);
}

export function splitAttachmentView(ref: string): { ref: string; locator?: string } {
  const index = ref.indexOf(attachmentView);
  if (index < 0) return { ref };
  try {
    const locator = decodeURIComponent(ref.slice(index + attachmentView.length));
    if (parseAttachmentPosition(locator)) return { ref: ref.slice(0, index), locator };
  } catch { /* 未识别的资源地址交给普通单据校验。 */ }
  return { ref };
}

export function findQuotedPassage(text: string, quote: string) {
  const compact = quote.replace(/\s+/gu, '');
  if (compact.length < 4 || quote.length > 180) throw new Error('请引用附件中 4 至 180 字的一段原文。');
  const indexes: number[] = [];
  let source = '';
  for (let i = 0; i < text.length; i++) {
    const character = text[i]!;
    if (/\s/u.test(character)) continue;
    indexes.push(i);
    source += character;
  }
  const match = source.indexOf(compact);
  if (match < 0) throw new Error('这段引用与当前页或段的原文不符，请使用读取出的原文。');
  const start = indexes[match]!;
  const end = indexes[match + compact.length - 1]! + 1;
  return { start, before: text.slice(Math.max(0, start - 56), start), quote: text.slice(start, end), after: text.slice(end, end + 56) };
}
