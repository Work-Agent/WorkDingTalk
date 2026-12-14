import { object } from './dws.js';

export type Field = { label: string; value: string; rows?: Field[][]; incomplete?: boolean };
type Row = Record<string, unknown>;

export function approvalTime(value: unknown) {
  const raw = String(value ?? '');
  const t = /^\d{13}$/.test(raw) ? Number(raw) : /^\d{10}$/.test(raw) ? Number(raw) * 1000
    : /T.*(?:Z|[+-]\d\d:\d\d)$/.test(raw) ? Date.parse(raw) : NaN;
  return Number.isFinite(t) && t > 0 ? t : undefined;
}

export function masked(row: Row) {
  return [row.mask, row.masked, row.isMasked, row.hidden, row.isHidden].some(v => v === true || v === 1 || v === '1' || v === 'true');
}

function decode(raw: unknown): unknown {
  if (typeof raw === 'string' && /^\s*[[{]/.test(raw)) {
    try { return JSON.parse(raw); } catch { /* 普通文本也可能以括号开头 */ }
  }
  return raw;
}

function scalar(value: unknown): string | undefined {
  if (typeof value === 'string') return value.trim() ? value : undefined;
  if (typeof value === 'boolean') return value ? '是' : '否';
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
}

function nameOf(row: Row) {
  return scalar(row.label) ?? scalar(row.name) ?? scalar(row.title);
}

// 展示字段仅取可读值，不把内部编号、扩展数据或下载地址串成可见文本。
function readable(value: unknown, depth = 0): string | undefined {
  if (depth > 5) return;
  const raw = decode(value);
  if (Array.isArray(raw)) {
    const parts = raw.map(item => readable(item, depth + 1));
    return parts.length && parts.every(Boolean) ? parts.join('、') : undefined;
  }
  const row = object(raw);
  if (!row) return scalar(raw);
  if (masked(row)) return '已隐藏';
  if (scalar(row.fileName)) return scalar(row.fileName);
  if (scalar(row.amount)) return [scalar(row.amount), scalar(row.currency)].filter(Boolean).join(' ');
  if (scalar(row.address)) return [scalar(row.address), scalar(row.detailAddress)].filter(Boolean).join(' ');
  const label = nameOf(row);
  const text = readable(row.displayValue ?? row.value ?? row.text, depth + 1);
  if (label && text && label !== text) return label + ' · ' + text;
  return text ?? label ?? scalar(row.userName) ?? scalar(row.deptName) ?? scalar(row.cityName);
}

function missing(label: string): Field {
  return { label, value: '未能完整解析，请在钉钉原单核对', incomplete: true };
}

function cells(value: unknown): unknown[] | undefined {
  const row = object(value);
  const list = decode(row?.rowValue ?? row?.cells ?? value);
  return Array.isArray(list) ? list : undefined;
}

export function displayField(row: Row, fallback = '未命名字段', depth = 0): Field | undefined {
  const type = row.componentType ?? row.componentName;
  if (type === 'TextNote') return;
  const labels = decode(row.name ?? row.label);
  const label = Array.isArray(labels) ? labels.map(scalar).filter(Boolean).join(' / ') || fallback : nameOf(row) ?? fallback;
  if (masked(row)) return { label, value: '已隐藏' };
  const raw = decode(row.value === '' ? row.displayValue : row.value ?? row.displayValue);
  if (raw == null || raw === '') return;
  if (depth > 4) return missing(label);
  const values = Array.isArray(raw) ? raw : object(raw)?.rows;
  if (type === 'TableField' || (Array.isArray(values) && values.some(v => object(v)?.rowValue !== undefined))) {
    if (!Array.isArray(values)) return missing(label);
    const rows = values.map((item): Field[] => {
      const entry = object(item);
      if (entry && masked(entry)) return [{label:'内容',value:'已隐藏'}];
      const columns = cells(item);
      if (!columns) return [missing('内容')];
      return columns.flatMap((cell,i) => {
        const field = object(cell);
        const key = '第 ' + (i + 1) + ' 列';
        if (!field) return [missing(key)];
        const shown = displayField(field, key, depth + 1);
        if (shown) return [shown];
        return (field.componentType ?? field.componentName) === 'TextNote' ? [] : [{ label: nameOf(field) ?? key, value: '未填写' }];
      });
    });
    return { label, value: rows.length + ' 行', rows,
      ...(rows.some(group => group.some(cell => cell.incomplete)) ? { incomplete: true } : {}) };
  }
  if (type === 'DDDateRangeField' && Array.isArray(raw) && raw.length >= 2) {
    const [start, end, ...extra] = raw.map(scalar);
    if (start && end) return {label, value: [start + ' 至 ' + end, ...extra].filter(Boolean).join(' · ')};
  }
  if (Array.isArray(raw) && !raw.length) return;
  const value = readable(raw) ?? readable(row.displayValue);
  return value ? {label, value} : missing(label);
}

// 与显示层应用相同的脱敏规则，避免从隐藏行重新提取出附件名。
export function visibleFiles(raw: unknown, depth = 0): Row[] {
  if (depth > 12) return [];
  const value = decode(raw);
  if (Array.isArray(value)) return value.flatMap(item => visibleFiles(item, depth + 1));
  const row = object(value);
  if (!row || masked(row)) return [];
  return [row, ...Object.values(row).flatMap(item => visibleFiles(item, depth + 1))];
}
