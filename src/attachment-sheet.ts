import type { Sheet } from 'read-excel-file/universal';

export const rowLimit = 40;
export const columnLimit = 24;

export function columnName(number: number) {
  let name = '';
  while (number > 0) {
    number--;
    name = String.fromCharCode(65 + number % 26) + name;
    number = Math.floor(number / 26);
  }
  return name;
}

export function sheetWidth(sheet: Sheet) {
  return sheet.data.reduce((max, row) => Math.max(max, row.length), 0);
}

export function cellText(value: Sheet['data'][number][number] | undefined) {
  return value instanceof Date ? value.toISOString() : String(value ?? '');
}

type Section = { firstRow: number; lastRow: number; firstColumn: number; lastColumn: number; text: string; cellOffset?: number };

// 优先按完整行分段。超长行按单元格分段，只有单个值本身过长时才拆开。
function* sections(sheet: Sheet, width: number, limit: number): Generator<Section> {
  const height = sheet.data.length;
  if (!height || !width) {
    yield { firstRow: 0, lastRow: 0, firstColumn: 0, lastColumn: 0, text: '' };
    return;
  }
  for (let top = 1; top <= height; top += rowLimit) {
    for (let left = 1; left <= width; left += columnLimit) {
      const right = Math.min(width, left + columnLimit - 1);
      let block: Section | undefined;
      for (let row = top; row <= Math.min(height, top + rowLimit - 1); row++) {
        const values = Array.from({ length: right - left + 1 }, (_, i) =>
          cellText(sheet.data[row - 1]![left - 1 + i]).replace(/[\t\r\n]/g, ' '));
        const prefix = row + '\t';
        const line = prefix + values.join('\t');
        if (block && block.text.length + 1 + line.length <= limit) {
          block.text += '\n' + line;
          block.lastRow = row;
          continue;
        }
        if (block) yield block;
        block = undefined;
        if (line.length <= limit) {
          block = { firstRow: row, lastRow: row, firstColumn: left, lastColumn: right, text: line };
          continue;
        }
        for (const [i, value] of values.entries()) {
          const length = limit - prefix.length;
          let start = 0;
          do {
            let end = Math.min(start + length, value.length);
            if (end < value.length && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--;
            yield { firstRow: row, lastRow: row, firstColumn: left + i, lastColumn: left + i,
              text: prefix + value.slice(start, end), ...(value.length > length ? { cellOffset: start } : {}) };
            start = end;
          } while (start < value.length);
        }
      }
      if (block) yield block;
    }
  }
}

export function sheetPart(sheet: Sheet, part: number, limit: number) {
  const columns = sheetWidth(sheet);
  let parts = 0;
  let selected: Section | undefined;
  for (const section of sections(sheet, columns, limit)) {
    if (++parts === part) selected = section;
  }
  if (!selected) throw new Error('该工作表没有这一段内容。');
  const { firstColumn, lastColumn, firstRow, lastRow } = selected;
  const range = firstRow ? columnName(firstColumn) + firstRow + ':' + columnName(lastColumn) + lastRow : '';
  return { ...selected, range, columns, rows: sheet.data.length, part, parts, more: part < parts,
    limitedColumns: lastColumn - firstColumn + 1 < columns };
}
