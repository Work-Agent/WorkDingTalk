import { attendanceUnit, type LeaveOption, type LeaveSuite, type LeaveUnit } from './application-contract.js';
import { attendanceTime, normalizeAttendanceTimes } from './application-time.js';
import { object } from './dws.js';

type Row = Record<string, unknown>;
const units = new Set<unknown>(['day', 'halfDay', 'hour', 'halfHour', 'limitHour']);
const enabled = (value: unknown) => value === true || value === 'true' || value === 1 || value === '1';

function text(value: unknown) {
  return typeof value === 'string' && value.trim() ? value : undefined;
}

function quantity(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(value))) return;
  const amount = Number(value);
  return Number.isFinite(amount) ? amount : undefined;
}

export function parseLeaveSuite(props: Row): LeaveSuite | undefined {
  const id = text(props.id);
  const label = props.label;
  if (!id || !Array.isArray(label) || label.length !== 2 || !label.every((item) => text(item))) return;
  const codes = Array.isArray(props.options) ? props.options.flatMap((raw) => {
    const code = text(object(raw)?.leaveCode);
    return code ? [code] : [];
  }) : [];
  const tag = text(object(props.push)?.pushTag);
  return { id, labels: [label[0] as string, label[1] as string], allowedCodes: [...new Set(codes)],
    typeLabel: text(props.attendTypeLabel) ?? (tag ? tag + '类型' : '') };
}

export function leaveChoices(response: Row, suite: LeaveSuite) {
  if (!Array.isArray(response.leaveTypes)) throw new Error('钉钉未返回当前账号可使用的假种。');
  return response.leaveTypes.flatMap((raw) => {
    const row = object(raw);
    const id = text(row?.leaveCode);
    const name = text(row?.leaveName);
    const unit = row?.leaveViewUnit;
    if (!row || !id || !name || !units.has(unit) || (suite.allowedCodes.length && !suite.allowedCodes.includes(id))) return [];
    const option: LeaveOption = { id, name, unit: unit as LeaveUnit };
    const balance = object(row.balance);
    const amount = quantity(balance?.remainQuota);
    const quotaUnit = balance?.quotaUnit;
    if (!enabled(row.balanceHidden) && amount !== undefined && units.has(quotaUnit)) {
      option.balance = { amount, unit: attendanceUnit(quotaUnit as LeaveUnit) === 'hour' ? '小时' : '天' };
      if (amount <= 0) option.unavailable = '今天可用的' + name + '余额为 ' + amount + ' ' + option.balance.unit + '。';
    }
    if (row.bizType === 'breastfeeding_leave_new' || (!row.bizType && name.includes('哺乳'))) {
      option.unavailable = '此假种需要在钉钉填写专用信息。';
    }
    const certificate = object(row.leaveCertificate);
    return [{ option, certificate, policyUnit: row.leaveUnit }];
  });
}
type LeaveChoice = ReturnType<typeof leaveChoices>[number];

export function normalizeLeaveValues(raw: unknown, complete: boolean): string[] {
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every((value) => typeof value === 'string')) {
    throw new Error('请选择假种并填写请假起止时间。');
  }
  const [choice, from, to] = raw as [string, string, string];
  if (complete && !choice.trim()) throw new Error('请选择假种。');
  if (choice.length > 160) throw new Error('假种标识不正确。');
  return [choice.trim(), ...normalizeAttendanceTimes([from, to], complete, '请假')];
}

export function leaveRange(raw: unknown, choices: LeaveChoice[]) {
  const [code, start, end] = normalizeLeaveValues(raw, true);
  const choice = choices.find(({ option }) => option.id === code);
  if (!choice) throw new Error('请选择当前钉钉账号可用的假种。');
  if (choice.option.unavailable) throw new Error(choice.option.unavailable);
  const from = attendanceTime(start!)!;
  const to = attendanceTime(end!)!;
  const unit = attendanceUnit(choice.option.unit);
  if (from.unit !== unit || to.unit !== unit) throw new Error('请按所选假种的计时单位填写起止时间。');
  if (from.ms > to.ms || (unit === 'hour' && from.ms === to.ms)) throw new Error('请假结束时间须在开始时间之后。');
  const checkTime = (time: typeof from, first: boolean) => {
    if (time.unit === 'hour') return time.value;
    const afternoon = time.value.endsWith('下午');
    const timeOfDay = time.unit === 'day' ? (first ? '00:00' : '23:59')
      : first ? (afternoon ? '12:00' : '00:00') : (afternoon ? '23:59' : '12:00');
    return time.date + ' ' + timeOfDay;
  };
  return { choice, start: from.value, end: to.value, startCheck: checkTime(from, true), endCheck: checkTime(to, false) };
}

export function leaveDuration(result: Row, corpId: string, choice: LeaveChoice) {
  const hours = quantity(result.durationInHour);
  const days = quantity(result.durationInDay);
  const hourly = attendanceUnit(choice.option.unit) === 'hour';
  if (result.success !== true || result.corpId !== corpId || hours === undefined || days === undefined ||
    !text(result.compressedValue) || !Array.isArray(result.detailList) || (hourly ? hours : days) <= 0) {
    throw new Error('钉钉未返回可核对的请假时长。');
  }
  const policy = choice.option.unit === 'hour' ? choice.policyUnit : choice.option.unit;
  if ((policy === 'halfHour' && !Number.isInteger(hours * 2)) || (policy === 'limitHour' && !Number.isInteger(hours))) {
    throw new Error('钉钉返回的时长不符合所选假种的计时粒度。');
  }
  const certificate = choice.certificate;
  if (enabled(certificate?.enable)) {
    const amount = quantity(certificate?.duration);
    const unit = certificate?.unit;
    if (amount === undefined || !['day', 'hour'].includes(String(unit))) {
      throw new Error('钉钉的请假证明规则无法核对，请在钉钉处理此假种。');
    }
    if ((hourly ? hours : days * 24) >= (unit === 'day' ? amount * 24 : amount)) {
      throw new Error('本次请假需要上传证明，请在钉钉填写。');
    }
  }
  return { hours, days, amount: hourly ? hours : days, unit: hourly ? '小时' as const : '天' as const };
}
