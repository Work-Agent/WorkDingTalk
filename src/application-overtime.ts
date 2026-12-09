import { randomUUID } from 'node:crypto';
import type { OvertimeControl, OvertimePreview, OvertimeSuite, OvertimeUnit } from './application-contract.js';
import { object } from './dws.js';
import { attendanceTime, normalizeAttendanceTimes } from './application-time.js';

const modes = { day: 1, halfDay: 2, hour: 3 } as const;
const shanghai = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
const shanghaiTime = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
const dayMs = 86_400_000;
type Row = Record<string, unknown>;
type Compensation = NonNullable<OvertimePreview['compensation']>;
export type OvertimeRule = { unit: OvertimeUnit; stamp: string };
export type OvertimeQuote = { calculation: Row; rows: Row[]; preview: OvertimePreview };
type Window = { start: string; end: string; dates: [string, string]; unit: OvertimeUnit; startMs: number; endMs: number };
type Daily = { workDate: number; durationInHour?: number; durationInDay?: number };
const overtimeTypes = ['day', 'halfDay', 'hour'] as const;

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function number(value: unknown): number | undefined {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))) return;
  const result = Number(value);
  if (Number.isFinite(result) && result >= 0) return result;
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.map(object).filter((item): item is Row => item !== undefined) : [];
}

export function parseOvertimeSuite(component: Row): OvertimeSuite | undefined {
  const props = object(component.props);
  if (props?.bizType !== 'attendance.batchovertime' || [true, 'true', 1, '1'].some((item) => [props.extract, component.extract].includes(item))) return;
  const unit = overtimeTypes.find((type) => props.unit === type);
  const id = str(props.id);
  const children = rows(component.children ?? props.children);
  const visible = object(props.childFieldVisible);
  const matching = (entries: Row[], alias: string) => entries.filter((row) => object(row.props)?.bizAlias === alias);
  function control(entries: Row[], alias: string, type: string, includeHidden = false, blankLabel = false): OvertimeControl | undefined {
    const matches = matching(entries, alias);
    const row = matches[0];
    const details = object(row?.props);
    if (matches.length !== 1 || (row?.componentName ?? row?.componentType) !== type || !details) return;
    if (!includeHidden && [true, 'true', 1, '1'].some((value) => [details.hidden, details.invisible].includes(value))) return;
    const key = str(details.id);
    const label = str(details.label);
    if (key && (label || blankLabel)) return { key, label: label ?? '', bizAlias: alias };
  }
  const start = control(children, 'startTime', 'DDDateField');
  const end = control(children, 'finishTime', 'DDDateField');
  const duration = control(children, 'duration', 'NumberField');
  // Some new templates hide the table for single-day entry and use it only for work-day splits.
  const table = control(children, 'everyDayDuration', 'TableField', true);
  const tableNode = matching(children, 'everyDayDuration')[0];
  const daily = rows(tableNode?.children ?? object(tableNode?.props)?.children);
  const date = control(daily, 'overtimeDate', 'DDDateField');
  const dailyDuration = control(daily, 'overtimeDuration', 'NumberField', false, true);
  const partner = visible?.partner !== false ? control(children, 'partner', 'InnerContactField') : undefined;
  const compensation = visible?.compensation !== false ? control(children, 'compensation', 'DDSelectField') : undefined;
  if (!id || !unit || !start || !end || !duration || !table || !date || !dailyDuration
    || [visible?.startTime, visible?.finishTime, visible?.duration].includes(false)) return;
  return { id, unit, start, end, duration, table, date, dailyDuration, partner, compensation };
}

export function overtimeWindow(raw: unknown): Window {
  const [from, to] = normalizeAttendanceTimes(raw, true, '加班').map((time) => attendanceTime(time)!);
  if (!from || !to || from.unit !== to.unit) throw new Error('请按相同单位填写加班时间。');
  if (to.ms < from.ms || (from.unit === 'hour' && to.ms === from.ms)) throw new Error('加班结束时间须在开始时间之后。');
  if (to.ms - from.ms > 7 * dayMs) throw new Error('加班时间跨度最多 7 天。');
  return { start: from.value, end: to.value, dates: [from.date, to.date], unit: from.unit, startMs: from.ms, endMs: to.ms };
}

function payload(response: Row): Row {
  const root = object(response.result ?? response.data ?? response);
  const result = object(root?.value);
  if (!result) throw new Error('钉钉未返回有效的加班校验结果。');
  return result;
}

export function readOvertimeRule(response: Row, userId: string): OvertimeRule {
  const rule = payload(response);
  const setting = object(rule.overtimeSettingVO);
  const reason = str(rule.reason) ?? str(setting?.reason);
  if (reason) throw new Error(reason);
  const mode = number(object(rule.interactModeMap)?.[userId] ?? rule.interactMode);
  const unit = overtimeTypes.find((type) => modes[type] === mode);
  if (!unit) throw new Error('钉钉没有返回该员工的加班单位。');
  return { unit, stamp: JSON.stringify([unit, setting ?? null]) };
}

function amount(row: Row, unit: OvertimeUnit): number {
  return number(unit === 'hour' ? row.durationInHour : row.durationInDay) ?? 0;
}

function displayTime(value: unknown) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(value)) return value.slice(0, 16).replace('T', ' ');
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) return shanghaiTime.format(value);
}

function workDate(value: unknown): number {
  const date = typeof value === 'number' ? value : typeof value === 'string' && /^\d{13}$/.test(value)
    ? Number(value) : typeof value === 'string' ? Date.parse(value.slice(0, 10) + 'T00:00:00+08:00') : NaN;
  if (!Number.isFinite(date) || date <= 0) throw new Error('钉钉返回的逐日明细缺少有效日期。');
  return date;
}

export function readOvertimeQuote(response: Row, unit: OvertimeUnit): OvertimeQuote {
  const data = payload(response);
  const alert = object(data.approveAlertInfo);
  if (Array.isArray(data.excludePrincipalUserIds) && data.excludePrincipalUserIds.length) throw new Error('钉钉将当前加班人排除在计算范围外。');
  if (number(data.overtimeDurationStatus) !== 0) throw new Error(str(data.message) ?? '钉钉拒绝了这段加班时间。');
  const details = rows(data.detailList);
  const messages = [str(data.userMessage), str(alert?.title), str(alert?.content)].filter((item): item is string => Boolean(item));
  const days = details.map((row) => {
    const info = object(row.approveInfo) ?? object(row.features) ?? {};
    const status = number(info.overtimeDurationStatus);
    const message = str(info.message);
    if (status === 2) throw new Error(message ?? '此日期不允许加班。');
    if (status === 1 && message) messages.push(message);
    return { date: shanghai.format(workDate(row.workDate)), from: displayTime(info.fromTime ?? info.applyFromTime),
      to: displayTime(info.toTime ?? info.applyToTime), amount: amount(info, unit) };
  });
  const total = amount(data, unit);
  if (!days.length || days.length > 8 || new Set(days.map(({ date }) => date)).size !== days.length
    || (total > 0 && (!str(data.durationUnit) || !str(data.compressedValue)
      || number(data.durationInDay) === undefined || number(data.durationInHour) === undefined))) {
    throw new Error('钉钉返回的加班时长或逐日明细不完整。');
  }
  return { calculation: data, rows: details,
    preview: { unit, amount: total, days, needsDaily: total === 0 || days.length > 1,
      messages: [...new Set(messages)], manualCompensation: data.overtimeRedressBy === 'manual', confirmed: false } };
}

export function overtimeConfirmation(raw: unknown, quote: OvertimeQuote): { total: number; amounts: number[]; details?: Daily[]; compensation?: Compensation } {
  const selection = object(raw);
  if (selection?.confirmed !== true) throw new Error('请先在表单确认加班时长。');
  const compensation = selection.compensation === 'vacation' || selection.compensation === 'charge' ? selection.compensation : undefined;
  if (quote.preview.manualCompensation && !compensation) throw new Error('请选择加班补偿方式。');
  if (!quote.preview.needsDaily) return { total: quote.preview.amount, amounts: quote.preview.days.map(({ amount }) => amount), compensation };
  const daily = selection.daily;
  if (!Array.isArray(daily) || daily.length !== quote.rows.length) throw new Error('请逐日核对并填写加班时长。');
  const amounts = daily.map((raw) => {
    const duration = number(raw);
    if (duration === undefined || duration > (quote.preview.unit === 'hour' ? 24 : 1)) {
      throw new Error('请核对每个工作日填写的加班时长。');
    }
    return duration;
  });
  const details = quote.rows.flatMap<Daily>((row, index) => {
    const duration = amounts[index]!;
    if (!duration) return [];
    return [{ workDate: workDate(row.workDate),
      ...(quote.preview.unit === 'hour' ? { durationInHour: duration } : { durationInDay: duration }) }];
  });
  const total = details.reduce((sum, item) => sum + (item.durationInHour ?? item.durationInDay ?? 0), 0);
  const limit = quote.preview.unit === 'hour' ? 7 * 24 : 7;
  if (!total || total > limit) throw new Error('请核对逐日加班时长。');
  return { total, amounts, details, compensation };
}

export function overtimeArgs(window: Window, confirmation?: ReturnType<typeof overtimeConfirmation>): string[] {
  const half = (time: string) => time.endsWith('上午') ? 'AM' : 'PM';
  const time = (value: string) => window.unit === 'hour' ? value + ':00' : value.slice(0, 10);
  return ['--biz-type', '1', '--new-overtime', '--duration-mode', String(modes[window.unit]),
    '--start', time(window.start), '--end', time(window.end),
    ...(window.unit === 'halfDay' ? ['--half-start', half(window.start), '--half-end', half(window.end)] : []),
    ...(confirmation ? [window.unit === 'hour' ? '--duration-in-hour' : '--duration-in-day', String(confirmation.total)] : []),
    ...(confirmation?.details ? ['--detail-list', JSON.stringify(confirmation.details)] : [])];
}

export function calculationDetail(row: Row) {
  const info = object(row.approveInfo) ?? {};
  const features = object(row.features) ?? {};
  const classInfo = object(row.classInfo) ?? {};
  const sections = rows(classInfo.sections ?? features.classSections);
  return {
    workDate: workDate(row.workDate), workTimeMinutes: number(row.workTimeMinutes), isRest: row.isRest ?? features.isRest,
    approveInfo: {
      fromTime: info.fromTime ?? features.applyFromTime, toTime: info.toTime ?? features.applyToTime,
      durationInDay: number(info.durationInDay ?? features.durationInDay),
      durationInHour: number(info.durationInHour ?? features.durationInHour),
      fromAcross: info.fromAcross ?? sections[0]?.startAcross, toAcross: info.toAcross ?? sections.at(-1)?.endAcross,
      overtimeDurationStatus: info.overtimeDurationStatus, message: info.message,
    },
    classInfo: { hasClass: classInfo.hasClass ?? features.hasClass, name: classInfo.name ?? features.className,
      sections: sections.map(({ durationMins: _duration, ...section }) => section), restSections: classInfo.restSections ?? [] },
  };
}

export function packOvertime(name: string, suite: OvertimeSuite, range: Window, quote: OvertimeQuote, employee: { id: string; name: string }) {
  if (!quote.preview.confirmed || !quote.preview.amount || !str(quote.calculation.compressedValue)) {
    throw new Error('请先核对并确认钉钉计算的加班时长。');
  }
  const fields: Row[] = [];
  if (suite.partner) {
    fields.push({ ...suite.partner, value: employee.name,
      extendValue: [{ avatar: '', emplId: employee.id, name: employee.name, read: false, readTime: 0, itemId: employee.id }] });
  }
  fields.push({ ...suite.start, value: range.start }, { ...suite.end, value: range.end });
  if (quote.rows.length > 1) {
    const value = quote.rows.map((raw, index) => ({
      rowNumber: suite.table.key + '_' + randomUUID().replaceAll('-', '').slice(0, 12),
      rowValue: [{ ...suite.date, value: quote.preview.days[index]!.date, extendValue: { status: str(raw.dayType) ?? '' } },
        { ...suite.dailyDuration, value: String(quote.preview.days[index]!.amount) }],
    }));
    fields.push({ ...suite.table, value: JSON.stringify(value), extendValue: JSON.stringify({ statValue: [], componentName: 'TableField' }) });
  }
  const calc = quote.calculation;
  fields.push({ ...suite.duration, label: quote.rows.length > 1 ? '总时长' : suite.duration.label, value: String(quote.preview.amount),
    extendValue: { unit: calc.durationUnit, durationUnit: range.unit, durationInDay: number(calc.durationInDay),
      durationInHour: number(calc.durationInHour), isModifiable: calc.modifiable, pushTag: '', extension: '{"tag":""}',
      detailList: quote.rows.map(calculationDetail), compressedValue: calc.compressedValue, featureMap: calc.featureMap,
      _from: range.start, _to: range.end } });
  if (quote.preview.manualCompensation && (!suite.compensation || !quote.preview.compensation)) throw new Error('请先核对加班补偿方式。');
  if (suite.compensation) {
    const key = quote.preview.manualCompensation ? quote.preview.compensation : undefined;
    fields.push(key ? { ...suite.compensation, value: key === 'vacation' ? '转调休' : '加班费', extendValue: { key } } : suite.compensation);
  }
  return { id: suite.id, name, value: JSON.stringify(fields), extValue: '' };
}
