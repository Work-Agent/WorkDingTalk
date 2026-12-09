import type { AttendanceControl, AttendanceReview, AttendanceUnit, GooutOption, GooutSuite, RepairPlan, RepairSuite } from './application-contract.js';
import { calculationDetail } from './application-overtime.js';
import { attendanceTime, normalizeAttendanceTimes } from './application-time.js';
import { object } from './dws.js';

type Row = Record<string, unknown>;
export type AttendanceWire = { id: string; name: string; value: string | number; extValue?: string };
const durationMode = { day: '1', halfDay: '2', hour: '3' } as const;
const dateTime = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
const isTrue = (value: unknown) => value === true || value === 'true' || value === 1 || value === '1';
const unitOf = (value: unknown): AttendanceUnit | undefined =>
  value === 'day' || value === 'halfDay' || value === 'hour' ? value : undefined;
const text = (value: unknown) => typeof value === 'string' && value.trim() ? value.trim() : undefined;
const rows = (values: unknown): Row[] => Array.isArray(values) ? values.map(object).filter((value): value is Row => value !== undefined) : [];

function child(component: Row, alias: string, type: string) {
  const props = object(component.props);
  if (object(props?.childFieldVisible)?.[alias] === false) return;
  const found = rows(component.children ?? props?.children).filter(row => object(row.props)?.bizAlias === alias);
  const [match] = found;
  if (found.length !== 1 || (match?.componentName ?? match?.componentType) !== type) return;
  const childProps = object(match?.props);
  const id = text(childProps?.id);
  const name = text(childProps?.label);
  if (id && name && childProps && !isTrue(childProps.hidden) && !isTrue(childProps.invisible)) return { id, name, props: childProps };
}

function control(field: { id: string; name: string }): AttendanceControl {
  return { id: field.id, name: field.name };
}

export function parseGooutSuite(component: Row): GooutSuite | undefined {
  const props = object(component.props);
  if (props?.bizType !== 'attendance.goout' || !isTrue(props.extract ?? component.extract)) return;
  const from = child(component, 'startTime', 'DDDateField');
  const to = child(component, 'finishTime', 'DDDateField');
  const duration = child(component, 'duration', 'NumberField');
  const category = child(component, 'type', 'DDSelectField');
  const traveler = child(component, 'traveler', 'InnerContactField');
  const options: GooutOption[] = rows(category?.props.options).flatMap(row => {
    const extension = object(row.extension);
    const unit = unitOf(extension?.unit);
    const id = text(row.key);
    const name = text(row.value);
    return unit && id && name && extension ? [{ id, name, unit, extension }] : [];
  });
  const unit = unitOf(props.unit);
  if (!from || !to || !duration || !unit || (category && (!options.length || options.length !== rows(category.props.options).length))) return;
  return { from: control(from), to: control(to), duration: control(duration), unit, options,
    ...(category ? { category: control(category) } : {}), ...(traveler ? { traveler: control(traveler) } : {}),
    travelerRequired: isTrue(traveler?.props.required) };
}

export function parseRepairSuite(component: Row): RepairSuite | undefined {
  const props = object(component.props);
  if (props?.bizType !== 'attendance.supply' || !isTrue(props.extract ?? component.extract)) return;
  const time = child(component, 'userCheckTime', 'DDDateField');
  const format = time?.props.format ?? 'yyyy-MM-dd HH:mm';
  if (!time || typeof format !== 'string' || !/^(?:yyyy|YYYY)-MM-(?:dd|DD) HH:mm(?::ss)?$/.test(format)) return;
  return { ...control(time), format };
}

export function gooutValues(raw: unknown, suite: GooutSuite, complete: boolean): string[] {
  if (!Array.isArray(raw) || raw.length < 3 || raw.length > 33 || !raw.every(value => typeof value === 'string')) {
    throw new Error('请填写外出类型、起止时间和同行人。');
  }
  const [category, start, end, ...travelers] = raw.map(value => value.trim());
  const option = suite.options.find(({ id, name }) => id === category || name === category);
  if ((category && !option) || (complete && suite.category && !option)) throw new Error('请选择当前钉钉模板的外出类型。');
  if ((!suite.traveler && travelers.length) || (complete && suite.travelerRequired && !travelers.length) ||
    travelers.some(name => !name || name.length > 80)) throw new Error('请核对同行人。');
  const unit = option?.unit ?? suite.unit;
  const times = normalizeAttendanceTimes([start, end], complete, '外出');
  const [from, to] = times.map(attendanceTime);
  if ([from, to].some(time => time && time.unit !== unit) ||
    (from && to && (from.ms > to.ms || (unit === 'hour' && from.ms === to.ms)))) throw new Error('外出时间须按模板单位填写，结束时间须在开始时间之后。');
  return [option?.id ?? '', ...times, ...new Set(travelers)];
}

export function gooutRequest(values: string[], suite: GooutSuite) {
  const [category, start, end, ...travelers] = gooutValues(values, suite, true) as [string,string,string,...string[]];
  const option = suite.options.find(({ id }) => id === category);
  const unit = option?.unit ?? suite.unit;
  const precise = (value: string) => unit === 'hour' ? value + ':00' : value.slice(0, 10);
  const half = (value: string) => value.endsWith('上午') ? 'AM' : 'PM';
  const startArg = precise(start);
  const endArg = precise(end);
  const args = ['--biz-type', '2', '--approve-biz-type', 'attendance.goout', '--duration-mode', durationMode[unit], '--start', startArg, '--end', endArg,
    ...(unit === 'halfDay' ? ['--half-start', half(start), '--half-end', half(end)] : [])];
  return { option, unit, start, end, startArg, endArg, travelers, args };
}

function nonnegative(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+(?:\.\d+)?$/.test(value))) return undefined;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : undefined;
}

export function gooutReview(suite: GooutSuite, request: ReturnType<typeof gooutRequest>, response: Row, travelers: { id: string; name: string }[]) {
  const result = object(object(response.data ?? response.result)?.value);
  const durationInDay = nonnegative(result?.durationInDay);
  const durationInHour = nonnegative(result?.durationInHour);
  const amount = request.unit === 'hour' ? durationInHour : durationInDay;
  const unit = text(result?.durationUnit);
  const compressedValue = text(result?.compressedValue);
  if (amount === undefined || amount <= 0 || durationInDay === undefined || durationInHour === undefined || !unit || !compressedValue ||
    !result || !Array.isArray(result.detailList) || !result.detailList.length ||
    Number(result.overtimeDurationStatus ?? 0) !== 0) throw new Error(text(result?.message) ?? '钉钉没有返回有效的外出时长。');
  const detailList = rows(result.detailList).map(calculationDetail);
  const {start, end, option} = request;
  const wire: AttendanceWire[] = [];
  if (option && suite.category) wire.push({ ...suite.category, value: option.name,
    extValue: JSON.stringify({ label: option.name, key: option.id, extension: option.extension }) });
  wire.push({ ...suite.from, value: start }, { ...suite.to, value: end }, { ...suite.duration, value: amount,
    extValue: JSON.stringify({ durationInDay, durationInHour, isModifiable: result.modifiable, unit, pushTag: '', extension: '{"tag":""}',
      detailList, compressedValue, _from: start, _to: end }) });
  if (suite.traveler && travelers.length) wire.push({ ...suite.traveler, value: JSON.stringify(travelers.map(({id}) => id)),
    extValue: JSON.stringify(travelers.map(({id,name}) => ({ emplId:id, name, avatar:'', itemId:id }))) });
  const review: AttendanceReview = { type: 'goout', amount, unit: request.unit === 'hour' ? '小时' : '天' };
  return { wire, review, stamp: [durationInDay, durationInHour, unit, detailList] };
}

export function repairValues(raw: unknown, complete: boolean): string[] {
  if (!Array.isArray(raw) || raw.length !== 2 || !raw.every(value => typeof value === 'string')) throw new Error('请填写补卡时间。');
  const [time = '', plan = ''] = raw.map(value => value.trim());
  const parsed = time ? attendanceTime(time) : undefined;
  if ((time || complete) && parsed?.unit !== 'hour') throw new Error('补卡须填写具体日期和时刻。');
  if (plan.length > 180) throw new Error('请选择钉钉返回的班次。');
  return [parsed?.value ?? '', plan];
}

export function repairPlans(response: Row) {
  const data = object(response.data ?? response.result ?? response);
  if (!data || !Array.isArray(data.plans)) throw new Error('钉钉未返回可核对的班次。');
  return rows(data.plans).flatMap(row => {
    const label = text(row.planTip);
    const [from, to] = Array.isArray(row.timeRange) ? row.timeRange.map(Number) : [];
    const stamp = Number(row.supplyDate);
    const workDate = Number(row.workDate);
    if (!label || !Number.isSafeInteger(stamp) || stamp <= 0 || !Number.isSafeInteger(workDate) || workDate <= 0 ||
      !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from! > to!) return [];
    const time = Math.min(to!, Math.max(from!, stamp));
    const key = [String(row.planId ?? ''), String(row.checkType ?? ''), workDate, from, to].join(':');
    const view: RepairPlan = { key, label, time: dateTime.format(time) };
    return [{ view, time, workDate, row }];
  });
}

export function repairWire(suite: RepairSuite, plan: ReturnType<typeof repairPlans>[number]): AttendanceWire {
  const { view, time, workDate, row } = plan;
  return { id: suite.id, name: suite.name, value: view.time + (suite.format.endsWith(':ss') ? ':00' : ''),
    extValue: JSON.stringify({ planId: row.planId, planTip: view.label, planText: row.planText, workDate, timeStamp: workDate, userCheckTime: time }) };
}
