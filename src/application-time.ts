import type { AttendanceUnit } from './application-contract.js';

const shanghai = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short' });
const shanghaiTime = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', dateStyle: 'short', timeStyle: 'short' });
const dayMs = 86_400_000;

export function attendanceTime(value: string): { date: string; value: string; ms: number; unit: AttendanceUnit } | undefined {
  const match = /^(\d{4}-\d{2}-\d{2})(?:[ T](\d{2}:\d{2}|上午|下午))?$/.exec(value.trim());
  if (!match) return;
  const date = match[1]!;
  const time = match[2] ?? '';
  const day = Date.parse(date + 'T00:00:00+08:00');
  if (!Number.isFinite(day) || shanghai.format(day) !== date) return;
  if (!time) return { date, value: date, ms: day, unit: 'day' };
  if (time === '上午' || time === '下午') {
    return { date, value: date + ' ' + time, ms: day + (time === '下午' ? dayMs / 2 : 0), unit: 'halfDay' };
  }
  const ms = Date.parse(date + 'T' + time + ':00+08:00');
  if (Number.isFinite(ms) && shanghaiTime.format(ms) === date + ' ' + time) {
    return { date, value: date + ' ' + time, ms, unit: 'hour' };
  }
}

export function normalizeAttendanceTimes(raw: unknown, complete: boolean, activity: string): string[] {
  if (!Array.isArray(raw) || raw.length !== 2 || !raw.every((value) => typeof value === 'string')) {
    throw new Error('请填写' + activity + '开始和结束时间。');
  }
  return raw.map((value) => {
    if (!complete && !value.trim()) return '';
    const time = attendanceTime(value);
    if (!time) throw new Error(activity + '时间格式不正确。');
    return time.value;
  });
}
